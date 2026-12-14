import base64
import binascii
import io
import ipaddress
import json
import hashlib
import math
import os
import re
import secrets
import threading
import traceback
import unicodedata
import uuid
from contextlib import contextmanager, nullcontext
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, ROUND_CEILING, ROUND_FLOOR, ROUND_HALF_UP
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urlparse

from fastapi import Body, Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
from fastapi.middleware.cors import CORSMiddleware
from PIL import Image, UnidentifiedImageError

# SQLite doesn't support row-level locking, so we use a threading lock for counter operations
_SQLITE_COUNTER_LOCK = threading.Lock()
# SQLite has no SELECT ... FOR UPDATE.  Serialize read/merge/write entity
# patches in-process; the conditional UPDATE below also detects a writer in a
# different process instead of silently overwriting its newer version.
_SQLITE_ENTITY_PATCH_LOCK = threading.Lock()
# Customer identity changes must serialize across a read/check/write cycle.
# PostgreSQL uses transaction-scoped advisory locks keyed by canonical phone;
# SQLite uses this process-wide guard (and its own single-writer guarantee).
_SQLITE_CUSTOMER_PHONE_LOCK = threading.RLock()
# Clothes orders and their product stock must commit as one unit. PostgreSQL
# uses row/advisory locks; SQLite needs a process-wide transaction guard.
_SQLITE_CLOTHES_LOCK = threading.Lock()
# User-role membership must be serialized when enforcing the invariant that
# at least one active Admin always remains.
_SQLITE_ADMIN_MEMBERSHIP_LOCK = threading.Lock()
# Credential issuance and revocation share one order: user, then credential
# rows. PostgreSQL uses a user-row lock; SQLite needs an equivalent guard.
_SQLITE_AUTH_LOCK = threading.RLock()
# Wallet balance checks and ledger inserts must be serialized in SQLite too;
# Postgres uses row locks on the participating user records instead.
_SQLITE_WALLET_LOCK = threading.Lock()
# Receipt transfers, ad funding, ad stops and receipt capacity edits share one
# money pool. SQLite has no row locks, so those operations need one guard too.
_SQLITE_FINANCIAL_LOCK = threading.RLock()
# Receipt numbers form one namespace even though older records store them in
# three JSON fields. SQLite needs one process-wide guard around the canonical
# read/check/write cycle; PostgreSQL uses per-number transaction advisory
# locks below.
_SQLITE_RECEIPT_NUMBER_LOCK = threading.RLock()

# Debug mode: set ALBAYAN_DEBUG_MODE=true to enable debug endpoints
DEBUG_MODE = os.getenv("ALBAYAN_DEBUG_MODE", "").strip().lower() in {"1", "true", "yes"}
APP_VERSION = (os.getenv("ALBAYAN_APP_VERSION") or "1.0.0").strip()[:40]
RELEASE_SHA = (os.getenv("ALBAYAN_RELEASE_SHA") or "development").strip()[:64]
# Whole-backup replacement is a maintenance operation. It is disabled on a
# live API unless an operator makes the risk explicit for an offline window.
ENABLE_ONLINE_IMPORT = os.getenv("ALBAYAN_ENABLE_ONLINE_IMPORT", "").strip().lower() in {"1", "true", "yes"}
SETUP_TOKEN = os.getenv("ALBAYAN_SETUP_TOKEN", "")

from .db import db_conn, get_database_url, get_engine, init_db, json_dumps, json_field_sql, json_fields_select_sql, json_loads, json_loads_or_raw, now_ms
from .startup_support import read_env_float, read_env_int
from . import delivery_workflow, receipt_serials
from .meta_ads import stop_meta_ads_worker
from .systems.ads_studio.social_studio import stop_social_studio_worker
from .rbac import VALID_USER_ROLES, _load_permissions, can_browse_user_directory, is_admin_receipt_completion, is_within_delivery_scope, normalize_permissions, user_has_permission
from .backfills import (
    backfill_covered_settled_receipts,
    backfill_customer_names,
    backfill_relink_baselines,
)
from .data_compatibility import DATA_COMPATIBILITY_VERSION
from .financial_compatibility import project_financial_entity
from .systems.ads_studio.ad_campaign_actions import (
    AD_CAMPAIGN_EDITABLE_STATUSES,
    REVIEWER_VISIBLE_STATUSES,
    apply_boost_campaign_fields,
    create_ad_campaign_actions_router,
    enforce_boost_submission_rules,
    normalize_ad_campaign_destination,
)
from .systems.ads_studio.ad_campaign_fields import prepare_ad_campaign_fields, validate_ad_campaign_image_source
from .delivery_ops import create_delivery_ops_router
from .office_alerts import create_office_alerts_router
from .audit_routes import create_audit_router
from .receipt_references import (
    build_receipt_reference_index as _build_receipt_reference_index,
    receipt_reference_reason as _receipt_reference_reason,
)
from .ad_final_spend import confirm_final_ad_spend, final_spend_audit_metadata
from .financial_relink_baseline import settled_relink_stop_baseline
from .legacy_lyd_debt import create_legacy_lyd_debt_router, record_receipt_cancel_trail, refuse_lyd_rate_patch, refuse_unpriced_lyd_debt, refuse_unpriced_lyd_edit, settle_lyd_figure_after_edit
from .ad_delete import batch_ad_receipt_ids as _batch_ad_receipt_ids, delete_ad_atomic as _delete_ad_atomic, release_batch_ads_for_delete as _release_batch_ads_for_delete
from .unpaid_receipt_growth import (
    UNPAID_RECEIPT_DEBT_INCREASE_FIELD as _UNPAID_RECEIPT_DEBT_INCREASE_FIELD,
    parse_unpaid_receipt_debt_increase as _parse_unpaid_receipt_debt_increase,
    reconcile_unpaid_receipt_debt as _reconcile_unpaid_receipt_debt,
    reconcile_stopped_unpaid_receipt_debt as _reconcile_stopped_unpaid_receipt_debt,
    reconcile_relinked_unpaid_receipt_debt as _reconcile_relinked_unpaid_receipt_debt,
    run_legacy_unpaid_receipt_overgrowth_backfill as _run_unpaid_receipt_backfill,
)
from .startup_financial_scan import (
    active_row_batches as _startup_active_row_batches,
    active_rows_for_receipt as _startup_active_rows_for_receipt,
    settle_rowless_driver_receipts as _settle_rowless_driver_receipts,
)
from .company_debt_coverage import (
    RECEIPT_COMPANY_COVERAGE_COLLECTION,
    RECEIPT_COMPANY_COVERAGE_MUTATION_COLLECTION,
    assert_budget_keeps_company_funds,
    company_pool_total_minor,
    company_row_receipt_ids,
    create_company_debt_coverage_router,
    follow_receipts_after_refund,
    release_company_coverage,
    restore_released_due_baselines,
    return_company_money,
    shrink_grown_receipt_after_release,
    protect_company_coverage_fields,
    release_company_rows_for_receipt_delete,
)
from .settlement_truth import (
    apply_coverage_settlement_truth as _apply_coverage_settlement_truth,
    apply_delivery_completion_truth as _apply_delivery_completion_truth,
    keep_delivered_collected_money as _keep_delivered_collected_money,
    receipt_paid_before_completion as _receipt_paid_before_completion,
)
from .unpaid_receipt_payment_plan import (
    canonicalize_unpaid_in_shop_payment_plan as _canonicalize_unpaid_in_shop_payment_plan,
    covered_closed_receipt_reopened as _covered_closed_receipt_reopened,
    enforce_explicit_paid_to_debt_conversion as _enforce_explicit_paid_to_debt_conversion,
    normalize_receipt_paid_pair as _financial_normalize_receipt_paid_pair,
    run_legacy_unpaid_receipt_payment_plan_backfill as _run_unpaid_payment_plan_backfill,
)
from .r5x_kept_debt_rows import kept_rows as _financial_kept_rows, price_sent_rows as _financial_price_sent_rows, rows_echo_budget as _financial_rows_echo_budget
from .auth_limits import (
    _app_exchange_rate_check,
    _app_handoff_rate_check,
    _client_ip,
    _rate_check,
    _rate_key,
    _rate_subject,
    _reset_confirm_rate_check,
    _reset_rate_check,
    _setup_rate_check,
)
from .app_links import WELL_KNOWN_PATHS, create_app_links_router
from .full_backup import AbortCutBackupDownload, create_full_backup_router
from .subscription_plans import (
    PLAN_SETTINGS_KEY,
    create_subscription_plans_router,
    plan_purchase_atomic,
)
from .wallet_payments import (
    campaign_capture_open_minor,
    create_wallet_payments_router,
    release_open_campaign_capture,
    wallet_campaign_holds_minor,
)
from .financial_core import (
    MAX_EXCHANGE_RATE,
    MAX_FINANCIAL_AMOUNT,
    MIN_EXCHANGE_RATE,
    _financial_ad_committed,
    _financial_ad_company_usage,
    _financial_ad_direct_coverage,
    _financial_ad_due_usage,
    _financial_ad_effective_amount,
    _financial_ad_explicit_usage,
    _financial_ad_general_usage,
    _financial_ad_holds_due_promise,
    _financial_ad_payment_status,
    _financial_allocation_map,
    _financial_clear_changed_remaining_confirmation,
    _financial_confirmed_remaining_minor,
    _financial_destroyed_receipt_create_error,
    _financial_drop_orphaned_lyd_twin,
    _financial_due_total,
    _financial_legacy_due_receipt_id,
    _financial_legacy_lyd_due_minor,
    _financial_minor,
    _financial_note_lyd_figure_cleared,
    _financial_outgoing,
    _financial_proportional_plan,
    _financial_rate,
    _financial_receipt_transferable,
    _financial_reduce_allocations,
    _financial_refund_lyd_fields,
    _financial_rowless_driver_gap,
    _financial_rows_from_allocation_map,
    _financial_shop_debt_link,
    _financial_status_aware_ad_spend,
    _financial_topup_base_end,
    _financial_unfunded_spend_is_debt,
    _financial_usd,
    _financial_valid_rate,
)
from .entity_projection import (
    COUNTED_MEDIA_FIELDS,
    INLINE_MEDIA_FIELDS,
    _inline_media_sql_projection,
    _project_entity_media,
    _without_inline_media,
    can_include_entity_media,
    can_read_related_receipt,
    drop_hidden_contact_writes,
    keep_stored_edit_history,
    project_entity_contacts,
)
from .receipt_payment_rows import validate_receipt_payment_rows
from .meta_ads import (
    META_AD_SERVER_FIELDS,
    META_PAGE_SERVER_FIELDS,
    create_meta_ads_router,
    guard_meta_ad_page_link,
    stamp_import_completion,
)
from .ad_media import create_ad_media_router, enforce_ad_photo_mutation_permissions, require_data_url_media
from .page_media import create_page_media_router
from .clothes_media import create_clothes_media_router
from .systems.ads_studio.social_studio import SOCIAL_STUDIO_COLLECTIONS, create_social_studio_router
from .systems.ads_studio.studio_api import create_studio_router
from .systems.ads_studio.studio_privacy import redact_staff_identity, register_redacted_type, scrub_studio_personal_data_conn, studio_audit_resources_conn  # P1-05, P1-16
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from .schemas import (
    AdminBulkImportRequest,
    AdminRestoreEntityRequest,
    AdMutationRequest,
    AdMutationResponse,
    AdStopRequest,
    AdStopResponse,
    AppLoginExchangeRequest,
    AppLoginHandoffRequest,
    BatchDeleteRequest,
    BootstrapResponse,
    ChangePasswordRequest,
    ClothesOrderMutationRequest,
    ClothesOrderMutationResponse,
    ClothesShipmentMutationRequest,
    ClothesShipmentMutationResponse,
    CreateUserRequest,
    CustomerMergeRequest,
    CustomerMergeResponse,
    EntityCreateRequest,
    EntityResponse,
    EntityUpdateRequest,
    LoginRequest,
    LoginResponse,
    PasswordResetConfirmRequest,
    PasswordResetRequest,
    ReceiptSettlementRequest,
    ReceiptSettlementResponse,
    ReceiptTransferRequest,
    ReceiptTransferResponse,
    SetupAdminRequest,
    SubscriptionPurchaseRequest,
    UpdateUserRequest,
    UserPublic,
    WalletReversalRequest,
    WalletTopUpRequest,
    WalletTransferRequest,
)
from .security import (
    PBKDF2_ITERATIONS_DEFAULT, constant_time_equal, hash_password, hash_token, new_id,
    new_session_cookie_value, normalize_signin_email, parse_session_cookie_value, require_strong_password, signin_email_or_400,
    verify_password, weak_password_reason,
)
from .auth_security import upgrade_password_hash_after_login
from .user_audit import user_create_audit_metadata, user_update_audit
from .http_security import apply_security_headers, set_security_headers
from .store_guards import STALE_BUILD_SCRIPT as _STALE_BUILD_SCRIPT, refuse_oversized_record as _refuse_oversized_record, refuse_unseen_customer_reference, plan_catalog_ids_kept_out_of_import, refuse_plan_catalog_delete
from .profitability import validate_dollar_purchase
from .operations import _business_today, FINANCIAL_CLOSE_COLLECTION, backup_key_state, create_operations_router, assert_financial_bulk_import_open, assert_financial_period_open, financial_period_is_closed, lock_financial_period_for_redaction, scrub_actor_name_stamps_conn, stop_operations_worker
register_redacted_type("exchangeRateHistory", ("userId",))  # P1-05: every account reads the Manager's rates; data.userId = who set one
# A throwaway PBKDF2 hash used to spend the SAME ~verify time on a login attempt
# for an unknown email as for a known one. Without it, the known-email path runs
# full-work-factor PBKDF2 while the unknown path returns instantly, and the timing
# gap discloses which emails have accounts (enumeration oracle).
_DUMMY_PASSWORD_HASH = hash_password("albayan-timing-equalizer")


_RECEIPT_NUMBER_FIELDS = ("serialNumber", "finalReceiptNo", "tempReceiptNo")
_RECEIPT_DIGIT_TRANSLATION = str.maketrans(
    "٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹",
    "01234567890123456789",
)


def _canonical_receipt_number(value: Any) -> str:
    """Canonical key shared by final, serial and temporary receipt numbers."""
    normalized = unicodedata.normalize("NFKC", str(value or ""))
    normalized = normalized.translate(_RECEIPT_DIGIT_TRANSLATION).strip().upper()
    return normalized[:80]


def _receipt_number_scan_sql(extra_where: str = "", extra_fields: tuple[str, ...] = ()) -> str:
    """Only the number fields, never the photos, for collision scans; PostgreSQL parses each row's JSON
    once (it parsed it once per field). ``extra_where`` is hard-coded SQL on entities columns."""
    fields = _RECEIPT_NUMBER_FIELDS + tuple(extra_fields)
    return json_fields_select_sql(fields, ("id",), "type='receipts' AND deleted=false" + extra_where)


def _receipt_number_row_fields(row: Any) -> dict[str, Any]:
    return {field: row.get(f"f_{field.lower()}") for field in _RECEIPT_NUMBER_FIELDS}


def _receipt_number_keys(data: Any) -> set[str]:
    source = data if isinstance(data, dict) else {}
    return {
        key
        for key in (_canonical_receipt_number(source.get(field)) for field in _RECEIPT_NUMBER_FIELDS)
        if key
    }


def _normalize_receipt_number_fields(data: dict[str, Any]) -> dict[str, Any]:
    for field in _RECEIPT_NUMBER_FIELDS:
        if field in data:
            data[field] = _canonical_receipt_number(data.get(field))
    return data


def _lock_receipt_number_keys_conn(conn: Any, keys: set[str], *, postgres: bool) -> None:
    if not postgres:
        return
    for key in sorted(keys):
        conn.execute(
            text(
                "SELECT pg_advisory_xact_lock("
                "hashtextextended(CAST(:key AS text), 0)"
                ")"
            ),
            {"key": f"receiptNumber:{key}"},
        )


def _validate_receipt_number_change_conn(
    conn: Any,
    receipt_id: str,
    old_data: Any,
    new_data: Any,
    *,
    postgres: bool,
    activating: bool = False,
) -> None:
    """Reject newly introduced canonical collisions, preserving legacy rows."""
    old_keys = set() if activating else _receipt_number_keys(old_data)
    introduced = _receipt_number_keys(new_data) - old_keys
    if not introduced:
        return
    _lock_receipt_number_keys_conn(conn, introduced, postgres=postgres)
    rows = conn.execute(
        text(_receipt_number_scan_sql(" AND id<>:receipt_id")),
        {"receipt_id": receipt_id},
    ).mappings().all()
    for row in rows:
        if introduced & _receipt_number_keys(_receipt_number_row_fields(row)):
            raise HTTPException(status_code=409, detail="Receipt number already exists")


def _receipt_number_exists(
    number: str, *, exclude_id: str | None = None, conn: Any | None = None
) -> bool:
    key = _canonical_receipt_number(number)
    if not key:
        return False
    excluded = str(exclude_id or "").strip()

    def scan(active: Any) -> bool:
        rows = active.execute(text(_receipt_number_scan_sql())).mappings().all()
        for row in rows:
            if excluded and str(row.get("id") or "") == excluded:
                continue
            if key in _receipt_number_keys(_receipt_number_row_fields(row)):
                return True
        return False

    # Callers inside a locked transaction pass their connection: opening a
    # second pooled connection there starved the small pool under load.
    if conn is not None:
        return scan(conn)
    with db_conn() as active:
        return scan(active)


def _receipt_serial_exists(serial: str, *, exclude_id: str | None = None) -> bool:
    """Compatibility helper for preflight messages; transaction guard is authoritative."""
    return _receipt_number_exists(serial, exclude_id=exclude_id)


# Auto-serial prefixes issued by the app for payment methods that come with no
# provider receipt (must mirror AUTO_SERIAL_GROUPS in src/14-forms.js and
# receipt_serials.AUTO_SERIAL_GROUPS):
#   S = LTT / Libyana / Madar   B = Bank Transfer (LYD|USD)
#   O = Transfer Office         E = Sadad / USDT
AUTO_SERIAL_PREFIXES = ("S", "B", "O", "E")


def _issue_free_auto_serial_conn(conn: Any, receipt_id: str, data: dict[str, Any], old_data: Any, *, postgres: bool) -> None:
    """A taken S/B/O/E number on an all-auto-paid receipt becomes its group's next free one (receipt_serials)."""
    receipt_serials.issue_free_auto_serial(
        conn, receipt_id, data, _receipt_number_keys(old_data), _canonical_receipt_number,
        scan_sql=_receipt_number_scan_sql(" AND id<>:receipt_id", receipt_serials.SCAN_FIELDS),
        lock=lambda key: _lock_receipt_number_keys_conn(conn, {key}, postgres=postgres),
    )


def _is_valid_serial_number(serial: str) -> bool:
    """
    Check if a serial number is valid.
    Valid formats:
    - Regular: digits only, no leading zeros (1, 123, 456, etc.)
    - Auto-serial: prefix + digits, no leading zeros (S1, B2, O3, E4, ...)
    """
    serial = _canonical_receipt_number(serial)
    # At most 18 digits. The key is cut at 80 characters, so one hand-made "S" + 79 nines made
    # every later automatic S number collide with itself (409 for good).
    return bool(re.fullmatch(r"[SBOE]?[1-9][0-9]{0,17}", serial))


def _validate_receipt_number_fields(data: Any) -> None:
    source = data if isinstance(data, dict) else {}
    for field in ("serialNumber", "finalReceiptNo"):
        if field not in source:
            continue
        value = _canonical_receipt_number(source.get(field))
        if value and not _is_valid_serial_number(value):
            raise HTTPException(
                status_code=400,
                detail=f"Invalid {field} (must be digits or S/B/O/E-prefixed, with no leading zero)",
            )
    if "tempReceiptNo" in source:
        temp_no = _canonical_receipt_number(source.get("tempReceiptNo"))
        if temp_no and not re.fullmatch(r"D[0-9]+", temp_no):
            raise HTTPException(status_code=400, detail="Invalid tempReceiptNo (expected D{n})")


def _temp_receipt_no_exists(
    temp_no: str, *, exclude_id: str | None = None, conn: Any | None = None
) -> bool:
    """Compatibility helper for preflight messages; transaction guard is authoritative."""
    return _receipt_number_exists(temp_no, exclude_id=exclude_id, conn=conn)


def _next_temp_delivery_receipt_no(created_by: str | None = None) -> str:
    """
    Generate the next sequential temp delivery receipt number (D{n}) safely.

    Uses a row-level lock on a dedicated counter entity in Postgres to avoid duplicates across users/devices.
    For SQLite, uses a threading lock to prevent race conditions in multi-threaded dev environments.
    """

    created_by = sanitize_str(str(created_by or ""))[:80] or None
    dialect = str(get_engine().dialect.name or "")
    now = now_ms()

    counter_type = "counters"
    counter_id = "temp_delivery_receipt_no"

    # Use threading lock for SQLite to prevent race conditions
    use_sqlite_lock = dialect != "postgresql"
    if use_sqlite_lock:
        _SQLITE_COUNTER_LOCK.acquire()
    
    try:
        return _next_temp_delivery_receipt_no_inner(created_by, dialect, now, counter_type, counter_id)
    finally:
        if use_sqlite_lock:
            _SQLITE_COUNTER_LOCK.release()


def _next_temp_delivery_receipt_no_inner(created_by: str | None, dialect: str, now: int, counter_type: str, counter_id: str) -> str:
    """Inner implementation of temp receipt number generation (called with appropriate lock held)."""
    with db_conn() as conn:
        # Lock the counter row (Postgres) to prevent races.
        if dialect == "postgresql":
            # Seed the counter row first, idempotently. FOR UPDATE cannot lock a
            # row that does not exist yet, so on a fresh DB two concurrent
            # first-use requests would both fall through to INSERT and the second
            # commit would raise an uncaught IntegrityError (500) on the (type,id)
            # primary key. ON CONFLICT DO NOTHING guarantees the row exists so the
            # FOR UPDATE below always has something to lock.
            conn.execute(
                text(
                    """
                    INSERT INTO entities (type, id, data_json, deleted, created_at, created_by, last_modified)
                    VALUES (:type, :id, :data_json, false, :created_at, :created_by, :last_modified)
                    ON CONFLICT (type, id) DO NOTHING
                    """
                ),
                {
                    "type": counter_type,
                    "id": counter_id,
                    "data_json": json_dumps({"last": 0, "updatedAt": now}),
                    "created_at": now,
                    "created_by": created_by,
                    "last_modified": now,
                },
            )
            row = (
                conn.execute(
                    text(
                        "SELECT data_json FROM entities WHERE type = :type AND id = :id FOR UPDATE"
                    ),
                    {"type": counter_type, "id": counter_id},
                )
                .mappings()
                .first()
            )
        else:
            row = (
                conn.execute(
                    text("SELECT data_json FROM entities WHERE type = :type AND id = :id"),
                    {"type": counter_type, "id": counter_id},
                )
                .mappings()
                .first()
            )

        last_n = 0
        if row and row.get("data_json"):
            try:
                data = json_loads(row["data_json"]) or {}
                last_n = int(data.get("last") or 0)
            except Exception:
                last_n = 0

        next_n = last_n + 1
        # Defense-in-depth: ensure uniqueness even if counter got out of sync.
        # ONE scan on this locked connection: a scan per number held the counter
        # lock for minutes after a backup import brought a thousand D numbers.
        taken: set[str] = set()
        for number_row in conn.execute(text(_receipt_number_scan_sql())).mappings().all():
            taken |= _receipt_number_keys(_receipt_number_row_fields(number_row))
        while f"D{next_n}" in taken:
            next_n += 1

        payload = {"last": int(next_n), "updatedAt": now}
        payload_json = json_dumps(payload)

        if row:
            conn.execute(
                text(
                    """
                    UPDATE entities
                    SET data_json = :data_json, deleted = false, last_modified = :last_modified
                    WHERE type = :type AND id = :id
                    """
                ),
                {
                    "data_json": payload_json,
                    "last_modified": now,
                    "type": counter_type,
                    "id": counter_id,
                },
            )
        else:
            conn.execute(
                text(
                    """
                    INSERT INTO entities (type, id, data_json, deleted, created_at, created_by, last_modified)
                    VALUES (:type, :id, :data_json, false, :created_at, :created_by, :last_modified)
                    """
                ),
                {
                    "type": counter_type,
                    "id": counter_id,
                    "data_json": payload_json,
                    "created_at": now,
                    "created_by": created_by,
                    "last_modified": now,
                },
            )

        return f"D{next_n}"


PROJECT_ROOT = Path(__file__).resolve().parent.parent
INDEX_PATH = PROJECT_ROOT / "index.html"
SCRIPT_PATH = PROJECT_ROOT / "script.js"
SCRIPT_MIN_PATH = PROJECT_ROOT / "script.min.js"
STYLE_PATH = PROJECT_ROOT / "style.css"
ASSETS_DIR = PROJECT_ROOT / "assets"
PRIVACY_PATH = PROJECT_ROOT / "privacy.html"
DELETE_ACCOUNT_PATH = PROJECT_ROOT / "delete-account.html"

COOKIE_NAME = "albayan_session"
SESSION_DURATION_MS = read_env_int("ALBAYAN_SESSION_MS", 8 * 60 * 60 * 1000)
# Opt-in "Remember me" sessions: a login carrying rememberMe=true gets this
# lifetime (session row expires_at AND cookie max-age) instead of the default.
# Expiry is enforced server-side per session in _auth_user_from_cookie, so the
# cookie lifetime is presentation only — the DB row is the authority.
SESSION_REMEMBER_DURATION_MS = read_env_int("ALBAYAN_SESSION_REMEMBER_MS", 30 * 24 * 60 * 60 * 1000)
# System-browser app login (Phase 2): the packaged iOS/Android apps open the
# hosted login page in the phone's real browser (passkeys/password managers
# work there); after the user signs in, the web session mints a ONE-TIME
# handoff code bound to a PKCE-style SHA-256 challenge and bounces back into
# the app (albayan://auth), which exchanges code+verifier for its own session.
# Codes are single-use, short-lived and stored hashed (like password resets).
APP_LOGIN_CODE_TTL_MS = read_env_int("ALBAYAN_APP_LOGIN_CODE_MS", 2 * 60 * 1000)
# Sessions minted through the app exchange default to the long "remember me"
# lifetime: a packaged phone app is a personal device, and re-driving the
# whole browser round-trip every 8 hours would be hostile. Operators can
# shorten it independently of the web remember-me lifetime.
APP_LOGIN_SESSION_MS = read_env_int("ALBAYAN_APP_SESSION_MS", SESSION_REMEMBER_DURATION_MS, lo=60_000)
# SECURITY: Default to secure cookies in production (HTTPS only)
# In development, can be set to False via environment variable.
# Tri-state: if the env var is set, honor its boolean value (so testing over
# plain HTTP on a LAN IP can turn Secure OFF); only when it is unset do we
# default to "secure unless DEBUG". The old expression `<truthy> or not DEBUG`
# could never be forced to False.
_COOKIE_SECURE_ENV = os.getenv("ALBAYAN_COOKIE_SECURE", "").strip().lower()
if _COOKIE_SECURE_ENV in {"1", "true", "yes"}:
    COOKIE_SECURE = True
elif _COOKIE_SECURE_ENV in {"0", "false", "no"}:
    COOKIE_SECURE = False
else:
    COOKIE_SECURE = not DEBUG_MODE


def _cookie_secure_for(request: Request) -> bool:
    """Secure flag for the session cookie of a plain web login.

    The explicit ALBAYAN_COOKIE_SECURE env override stays authoritative. When
    it is unset, follow the scheme the client actually used instead of the
    static `not DEBUG_MODE` default: phones opening http://<lan-ip>:<port>
    would otherwise receive a Secure cookie that no browser stores over plain
    HTTP, making every login loop straight back to the sign-in screen.
    Trusting x-forwarded-proto here is downgrade-proof: forging "https" over
    direct HTTP only yields a Secure cookie the forger's own browser discards.
    """
    if _COOKIE_SECURE_ENV in {"1", "true", "yes"}:
        return True
    if _COOKIE_SECURE_ENV in {"0", "false", "no"}:
        return False
    fwd = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
    return request.url.scheme == "https" or fwd == "https"

# If set, ALL requests must include the origin secret header (added by Cloudflare) or they'll be blocked.
# This protects your ALB/origin from being accessed directly if someone finds the ALB DNS name.
ORIGIN_SECRET_HEADER = os.getenv("ALBAYAN_ORIGIN_HEADER", "X-Albayan-Origin").strip() or "X-Albayan-Origin"
# Allow a comma-separated list to support secret rotation with zero downtime.
ORIGIN_SECRETS = [s.strip() for s in os.getenv("ALBAYAN_ORIGIN_SECRET", "").split(",") if s.strip()]
# Health checks, the two Google Play policy URLs, and the app-link
# verification files must remain reachable without the private reverse-proxy
# header (Google's and Apple's crawlers cannot send it).  Use exact paths, not
# prefixes: a prefix check such as ``/privacy...`` could accidentally expose a
# future API.
ORIGIN_BYPASS_PATHS = frozenset(
    {
        "/api/health",
        "/api/health/live",
        "/api/health/ready",
        "/privacy",
        "/delete-account",
        *WELL_KNOWN_PATHS,
    }
)

# Client identity and every auth rate-limit bucket live in server/auth_limits.py
# (main.py line cap). Imported at the top because the login, reset, setup and
# app-login routes below call them, and the tuning knobs travelled with them.
# The reset-token lifetime is not a rate limit, so it stayed here with the
# route that mints the token.
PASSWORD_RESET_TOKEN_MS = read_env_int("ALBAYAN_PASSWORD_RESET_TOKEN_MS", 15 * 60 * 1000)
PASSWORD_RESET_DEV_RETURN_CODE = os.getenv("ALBAYAN_DEV_PASSWORD_RESET_RETURN_CODE", "").strip().lower() in {"1", "true", "yes"}
BLOCKED_KEYS = {"__proto__", "prototype", "constructor"}
# Response-only hints used by lightweight collection sync. Never accept these
# from a client or persist them in data_json; the server always recomputes them
# from the authoritative inline media fields.
TRANSPORT_ONLY_KEYS = {"_mediaOmitted", "_photoCount"}

# BEST PRACTICE: Maximum input length limits to prevent DoS
MAX_INPUT_LENGTH = 10000  # Maximum length for text inputs
# Data-URL image fields (receiptImage, photos[]) are base64 and legitimately
# far larger than a text field. Cap them well above a real photo but under the
# 10MB request-size middleware, so they are never silently truncated (which
# would corrupt the image) while still bounding memory.
MAX_DATA_URL_LENGTH = 8 * 1024 * 1024
MAX_JSON_DEPTH = 20  # Maximum nesting depth for JSON

# Financial validation constants: MAX_FINANCIAL_AMOUNT / MAX_EXCHANGE_RATE /
# MIN_EXCHANGE_RATE moved to financial_core.py (imported above) with the pure
# money readers.
# A delivery driver enters the cash actually collected. A genuine over-collection
# (a tip or rounding) is small; an implausibly large amount — whether a fat-finger
# or an attempt to mint spendable ad credit — must be refused and handled by the
# office. Blocked only when BOTH the ratio and the absolute overage are exceeded,
# so ordinary tips and legitimately large deliveries still complete.
_DELIVERY_OVERPAY_RATIO = read_env_float("ALBAYAN_DELIVERY_OVERPAY_RATIO", 3.0, lo=0.0, hi=1_000_000.0)  # nan/inf 500ed every completion
_DELIVERY_OVERPAY_ABS_LOCAL = read_env_float("ALBAYAN_DELIVERY_OVERPAY_ABS_LOCAL", 10000.0, lo=0.0, hi=1_000_000_000.0)
MIN_FINANCIAL_AMOUNT = 0  # No negative amounts allowed

# Fields that should be validated as financial amounts (no negatives, reasonable max)
FINANCIAL_AMOUNT_FIELDS = {
    "amountUSD", "amountLocal", "amount", "debtAmountUSD", "debtAmountLocal",
    "spentUSD", "spentLocal", "remainingUSD", "remainingLocal",
    "collectedAmount", "amountCollectedFromCustomer", "quotedDeliveryFee",
    "actualDeliveryFeeCollected", "deliveryFeeCollected", "overpaidAmount",
    "remainingDue", "dueAmountToUseUSD", "dueAmountToUseLYD"
}

EXCHANGE_RATE_FIELDS = {"exchangeRate", "rate"}


def validate_financial_amount(value: Any, field_name: str = "") -> float:
    """Validate and sanitize a financial amount."""
    try:
        amount = float(value)
    except (TypeError, ValueError, OverflowError):  # a 400-digit integer is valid JSON
        return 0.0

    # Check for special float values
    if not math.isfinite(amount):
        return 0.0

    # No negative amounts
    if amount < MIN_FINANCIAL_AMOUNT:
        return 0.0

    # Cap at maximum
    if amount > MAX_FINANCIAL_AMOUNT:
        return MAX_FINANCIAL_AMOUNT

    # Round to 2 decimal places to avoid floating point issues
    return round(amount, 2)


def validate_exchange_rate(value: Any) -> float:
    """Validate and sanitize an exchange rate."""
    try:
        rate = float(value)
    except (TypeError, ValueError, OverflowError):
        return 1.0

    # Check for special float values
    if not math.isfinite(rate):
        return 1.0

    # Clamp to valid range
    if rate < MIN_EXCHANGE_RATE:
        return MIN_EXCHANGE_RATE
    if rate > MAX_EXCHANGE_RATE:
        return MAX_EXCHANGE_RATE

    return round(rate, 4)


def sanitize_str(s: str, max_length: int = MAX_INPUT_LENGTH) -> str:
    # Server-side defense-in-depth (frontend already escapes output)
    # SECURITY: the result must not change when it is cleaned a second time. Characters are removed
    # FIRST and the edges stripped AFTER: the old order (strip, then remove "<" and ">") turned
    # "< cpay:..." into " cpay:..." here and into "cpay:..." in the writer's second pass, so every
    # check made on the first result (reserved wallet keys, server-owned field names) was passed by
    # a value the database then stored as the protected one.
    s = (s or "").replace("\x00", "").replace("<", "").replace(">", "")
    if not s.isascii():
        s = s.encode("utf-8", "ignore").decode("utf-8")  # a lone surrogate (valid JSON) cannot be stored or returned
    s = s.strip()
    # BEST PRACTICE: Enforce maximum length to prevent DoS attacks
    if len(s) > max_length:
        s = s[:max_length].strip()  # a cut can end on a space, which a second pass would remove
    # Prevent javascript: protocol
    s_low = s.lower()
    if s_low.startswith("javascript:") or s_low.startswith("vbscript:"):
        return ""
    return s


SAFE_ENTITY_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$")

# These are relationship identifiers consumed by current business flows and
# must match the browser validator in src/02-security.js.  Deliberately do not
# validate every nested key named ``id``: passkeys[].id, for example, is an
# opaque WebAuthn credential and is not a database record identifier.
RELATIONSHIP_ID_FIELDS = {
    "adId",
    "customerId",
    "creatorId",
    "deliveryPersonId",
    "driverId",
    "fromUserId",
    "fundingReceiptId",
    "linkedDeliveryReceiptId",
    "linkedReceiptId",
    "orderId",
    "pageId",
    "paymentTxId",
    "productId",
    "receiptId",
    "referenceId",
    "resourceId",
    "serviceId",
    "shipmentId",
    "targetCustomerId",
    "targetUserId",
    "toCustomerId",
    "toReceiptId",
    "toUserId",
    "transactionId",
    "transferFromCustomerId",
    "transferFromReceiptId",
    "userId",
}
RELATIONSHIP_ID_LIST_FIELDS = {
    "adReceiptIds",
    "customerIds",
    "linkedCustomerIds",
    "receiptIds",
}


def validate_entity_id(value: Any) -> str:
    """Reject unsafe IDs exactly as supplied; never sanitize/rewrite them."""
    raw = str(value or "")
    if not SAFE_ENTITY_ID_RE.fullmatch(raw):
        raise HTTPException(
            status_code=400,
            detail="Invalid entity id (use 1-80 letters, numbers, dot, underscore, colon or hyphen)",
        )
    return raw


def validate_relationship_ids(value: Any, path: str = "data", depth: int = 0) -> None:
    """Reject unsafe known relationship IDs without rewriting stored links."""
    if depth > 12 or value is None:
        return
    if isinstance(value, list):
        for index, child in enumerate(value):
            validate_relationship_ids(child, f"{path}[{index}]", depth + 1)
        return
    if not isinstance(value, dict):
        return

    for key, child in value.items():  # the path text echoes client keys: a lone surrogate cannot be sent back (500)
        child_path = f"{path}.{key}" if str(key).isascii() else f"{path}.{str(key).encode('utf-8', 'replace').decode('utf-8')}"
        if key in RELATIONSHIP_ID_FIELDS:
            blank = child is None or (isinstance(child, str) and child.strip() == "")
            if not blank and (not isinstance(child, str) or not SAFE_ENTITY_ID_RE.fullmatch(child)):
                raise HTTPException(status_code=400, detail=f"Unsafe relationship identifier at {child_path}")
        elif key in RELATIONSHIP_ID_LIST_FIELDS and child is not None:
            if not isinstance(child, list):
                raise HTTPException(status_code=400, detail=f"Invalid relationship identifier list at {child_path}")
            for index, item in enumerate(child):
                if not isinstance(item, str) or not SAFE_ENTITY_ID_RE.fullmatch(item):
                    raise HTTPException(
                        status_code=400,
                        detail=f"Unsafe relationship identifier at {child_path}[{index}]",
                    )

        if isinstance(child, (dict, list)):
            validate_relationship_ids(child, child_path, depth + 1)


_FIELD_NAME_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


def sanitize_json(obj: Any, depth: int = 0, parent_key: str = "") -> Any:
    # BEST PRACTICE: Use constant for max depth
    if depth > MAX_JSON_DEPTH:
        return None  # Return None instead of unsanitized obj for security
    if obj is None:
        return None
    if isinstance(obj, str):
        # Base64 image data URLs must not be truncated to 10k (that corrupts
        # the image). They contain no HTML anyway. Give them a large cap.
        if obj.startswith("data:image/"):
            # Refuse rather than slice: a cut data URL is a corrupt image.
            if len(obj) > MAX_DATA_URL_LENGTH:
                raise HTTPException(status_code=413, detail="Photo is too large")
            return sanitize_str(obj, MAX_DATA_URL_LENGTH)
        # A number sent as TEXT in a money field skipped the checks below: "-5" was stored as sent
        # (the screens read a negative receipt) while the number -5 became 0. Numeric text in a
        # record's OWN money fields now gets the same treatment as a number; other text is left as
        # it was, and so are payment rows (their own validator reads them, and they are stored as typed).
        if depth == 1 and (parent_key in FINANCIAL_AMOUNT_FIELDS or parent_key in EXCHANGE_RATE_FIELDS):
            try:
                float(obj.strip())
            except (ValueError, OverflowError):
                return sanitize_str(obj)
            return validate_financial_amount(obj.strip(), parent_key) if parent_key in FINANCIAL_AMOUNT_FIELDS else validate_exchange_rate(obj.strip())
        return sanitize_str(obj)
    if isinstance(obj, (int, float)):
        # Validate financial amounts and exchange rates
        if parent_key in FINANCIAL_AMOUNT_FIELDS:
            return validate_financial_amount(obj, parent_key)
        if parent_key in EXCHANGE_RATE_FIELDS:
            return validate_exchange_rate(obj)
        # For other numeric fields, just ensure finite value
        if isinstance(obj, float) and not math.isfinite(obj):
            return 0.0
        return obj
    if isinstance(obj, bool):
        return obj
    if isinstance(obj, list):
        return [sanitize_json(x, depth + 1, parent_key) for x in obj]
    if isinstance(obj, dict):
        out: dict[str, Any] = {}
        for k, v in obj.items():
            if not isinstance(k, str):
                continue
            if k in BLOCKED_KEYS or k in TRANSPORT_ONLY_KEYS:
                continue
            sk = sanitize_str(k, 100)
            if not sk or sk in BLOCKED_KEYS or sk in TRANSPORT_ONLY_KEYS:
                continue
            # A FIELD NAME is sent exactly or not at all. " companyCoveredUSD", "< metaAdId" or a
            # 101-character name that cleaning turns into a real field name is dropped: checks compare
            # exact names, and such a key (also one stored before this rule) became the server-owned
            # field at the next save. Free-text keys (names, colours) are still just tidied.
            if sk != k and _FIELD_NAME_RE.fullmatch(sk):
                continue
            # Pass field name to child for validation context
            out[sk] = sanitize_json(v, depth + 1, sk)
        return out
    return obj


def _ensure_minified_script() -> None:
    """
    Delete any script.min.js left behind by an older image.

    Minification is DISABLED and must not come back through rjsmin. rjsmin is an
    ES5-era minifier that cannot parse NESTED template literals: at the inner
    backtick it believes it is back in code and starts deleting "redundant"
    whitespace from what is really string content. This bundle is one big nested
    template literal, so it silently corrupted the served file:

        `${n} group${n > 1 ? 's' : ''} with the same name`
            -> `${n}group${n > 1 ? 's' : ''}with the same name`   ("48groupswith")

    It is not only cosmetic — the same rule eats the space in
    `class="x ${cond ? 'a' : ''} y"`, welding two CSS classes into one and
    breaking styling. Only script.js is affected (studio.js/clothes.js were
    never minified), and only in the container, which is why it never showed up
    in local development or in the test suite.

    Serving script.js raw costs about 184 KB more per gzipped load. Correct text
    is worth more than that; a template-literal-aware minifier (esbuild/terser at
    npm build time) can win the bytes back later without risking the content.
    """
    try:
        if SCRIPT_MIN_PATH.exists():
            SCRIPT_MIN_PATH.unlink()
            print("[albayan] Removed stale script.min.js (minification disabled)")
    except Exception as e:
        # Fail open: a leftover file must never stop the app from starting.
        print(f"[albayan] Could not remove script.min.js: {type(e).__name__}")


def parse_permissions_json(permissions_json: str | None) -> dict[str, list[str]]:
    if not permissions_json:
        return {}
    try:
        data = json.loads(permissions_json)
        if isinstance(data, dict):
            out: dict[str, list[str]] = {}
            for k, v in data.items():
                if isinstance(k, str) and isinstance(v, list):
                    out[k] = [str(x) for x in v]
            return out
    except Exception:
        return {}
    return {}


def user_row_to_public(row: dict[str, Any]) -> UserPublic:
    return UserPublic(
        id=row["id"],
        name=row["name"],
        email=row["email"],
        role=row["role"],
        permissions=parse_permissions_json(row.get("permissions_json")),
    )


def _is_trusted_app_origin(origin: str) -> bool:
    """
    True for origins that are explicitly allowlisted for cross-origin use:
    the packaged Capacitor/Ionic mobile apps and any ALBAYAN_CORS_ORIGINS
    entries. These are exact-string matches against the CORS allowlist (the
    same list the CORS middleware enforces), so a hostile website's origin
    can never pass.
    """
    try:
        return bool(origin) and origin in CORS_ORIGINS
    except NameError:
        # CORS_ORIGINS not initialized yet (import order) — be strict.
        return False


def require_same_origin(request: Request):
    """
    Enhanced CSRF protection for cookie-based auth.
    Checks both Origin and Referer headers with proper fallback.
    Explicitly allowlisted app origins (Capacitor/Ionic mobile shells,
    ALBAYAN_CORS_ORIGINS) are accepted as trusted cross-origin callers.
    For production, also run behind HTTPS + reverse proxy.
    """
    origin = request.headers.get("origin")
    referer = request.headers.get("referer")
    host = request.headers.get("host")

    # SECURITY FIX: Must have at least one of origin/referer.
    # Exception: the packaged mobile apps use Capacitor's native HTTP layer
    # (CapacitorHttp — required because iOS WKWebView blocks cross-site
    # cookies), and native requests carry no Origin/Referer at all. They DO
    # always carry the app's custom X-Request-ID header. That header is a
    # safe CSRF marker: HTML forms cannot set custom headers, and fetch()
    # from a hostile website would need a CORS preflight that only
    # allowlisted origins pass. (Standard custom-request-header defense.)
    if not origin and not referer:
        if request.headers.get("x-request-id"):
            return
        raise HTTPException(status_code=403, detail="Missing origin/referer header")

    # Packaged mobile apps and explicitly configured frontends are trusted:
    # they legitimately call the API from a different origin.
    if _is_trusted_app_origin(origin):
        return
    try:  # the phone apps' own page (capacitor://localhost/...): their GETs carry it as Referer, with no Origin
        _ref = urlparse(referer) if referer and not origin else None
    except ValueError:
        _ref = None
    if _ref and _ref.scheme and _ref.netloc and _is_trusted_app_origin(f"{_ref.scheme}://{_ref.netloc}"):
        return
    if not host:  # nothing to compare against; browsers always send one
        raise HTTPException(status_code=403, detail="Missing host header")

    # Check origin if present
    if origin and host:
        # Extract hostname from origin (handles ports)
        try:
            origin_host = urlparse(origin).netloc or origin.replace("https://", "").replace("http://", "").split("/")[0]
            if host != origin_host:
                raise HTTPException(status_code=403, detail="Origin mismatch")
        except Exception:
            raise HTTPException(status_code=403, detail="Invalid origin")
    
    # Check referer as fallback if origin missing
    if not origin and referer and host:
        try:
            referer_host = urlparse(referer).netloc or referer.replace("https://", "").replace("http://", "").split("/")[0]
            # SECURITY FIX: Use strict equality, not substring match
            # 'host in referer_host' would allow evil-good.com to match good.com
            if host != referer_host:
                raise HTTPException(status_code=403, detail="Referer mismatch")
        except Exception:
            raise HTTPException(status_code=403, detail="Invalid referer")


def _get_user_by_email(email: str) -> Optional[dict[str, Any]]:
    with db_conn() as conn:
        row = (
            conn.execute(
                text("SELECT * FROM users WHERE lower(email)=lower(:email) AND deleted = false LIMIT 1"),
                {"email": str(email).lower()},  # lower-cased as it was stored: the database's lower() skips or differs on non-ASCII letters
            )
            .mappings()
            .first()
        )
        return dict(row) if row else None


def _get_user_by_id(user_id: str) -> Optional[dict[str, Any]]:
    with db_conn() as conn:
        row = (
            conn.execute(
                text("SELECT * FROM users WHERE id = :id AND deleted = false LIMIT 1"),
                {"id": user_id},
            )
            .mappings()
            .first()
        )
        return dict(row) if row else None


def _get_user_by_id_any(user_id: str) -> Optional[dict[str, Any]]:
    """Fetch a user by id including deleted users (used for post-update reads)."""
    with db_conn() as conn:
        row = (
            conn.execute(
                text("SELECT * FROM users WHERE id = :id LIMIT 1"),
                {"id": user_id},
            )
            .mappings()
            .first()
        )
        return dict(row) if row else None


def _auth_mutation_guard():
    return nullcontext() if str(get_engine().dialect.name or "") == "postgresql" else _SQLITE_AUTH_LOCK


def _auth_lock_user_conn(conn: Any, user_id: str) -> Optional[dict[str, Any]]:
    suffix = " FOR UPDATE" if str(get_engine().dialect.name or "") == "postgresql" else ""
    row = conn.execute(
        text(f"SELECT * FROM users WHERE id=:id LIMIT 1{suffix}"),
        {"id": user_id},
    ).mappings().first()
    return dict(row) if row and not bool(row.get("deleted")) else None


def _auth_password_snapshot_matches(current: dict[str, Any], verified: dict[str, Any]) -> bool:
    return all(
        current.get(key) == verified.get(key)
        for key in ("password_hash", "password_salt", "password_algo", "password_iterations")
    )


def _revoke_user_credentials_conn(conn: Any, user_id: str) -> None:
    """Call while holding the user lock, in the password/deletion transaction."""
    for table in ("sessions", "app_logins", "password_resets"):
        conn.execute(text(f"DELETE FROM {table} WHERE user_id=:uid"), {"uid": user_id})


def _insert_session_conn(
    conn: Any, user_id: str, request: Request, duration_ms: Optional[int] = None
) -> tuple[str, str]:
    """Insert after the caller locks/validates the user and its proof of access."""
    session_id = new_id("sess")
    token = new_id("tok")
    token_hash = hash_token(token)
    now = now_ms()
    # duration_ms is chosen by the caller from server-side constants only
    # (SESSION_DURATION_MS / SESSION_REMEMBER_DURATION_MS) — never client input.
    lifetime_ms = SESSION_DURATION_MS if duration_ms is None else max(60_000, int(duration_ms))
    expires = now + lifetime_ms
    ip = _client_ip(request)[:80]  # VARCHAR(80)
    ua = request.headers.get("user-agent")

    conn.execute(
        text(
            """
            INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at, ip, user_agent)
            VALUES (:id, :user_id, :token_hash, :created_at, :expires_at, :last_seen_at, :ip, :user_agent)
            """
        ),
        {
            "id": session_id,
            "user_id": user_id,
            "token_hash": token_hash,
            "created_at": now,
            "expires_at": expires,
            "last_seen_at": now,
            "ip": ip,
            "user_agent": ua,
        },
    )

    return session_id, token


def _create_session(
    user_id: str, request: Request, duration_ms: Optional[int] = None,
    *, verified_user: dict[str, Any],
) -> tuple[str, str]:
    with _auth_mutation_guard(), db_conn() as conn:
        current = _auth_lock_user_conn(conn, user_id)
        if not current or not _auth_password_snapshot_matches(current, verified_user):
            raise HTTPException(status_code=409, detail="Account changed during login. Please try again.")
        return _insert_session_conn(conn, user_id, request, duration_ms)


def _delete_session(session_id: str):
    with db_conn() as conn:
        conn.execute(text("DELETE FROM sessions WHERE id = :id"), {"id": session_id})


def _auth_user_from_cookie(request: Request) -> Optional[dict[str, Any]]:
    cookie_val = request.cookies.get(COOKIE_NAME)
    parsed = parse_session_cookie_value(cookie_val or "")
    if not parsed:
        return None
    session_id, token = parsed
    token_h = hash_token(token)

    with db_conn() as conn:
        sess = (
            conn.execute(
                text("SELECT * FROM sessions WHERE id = :id LIMIT 1"),
                {"id": session_id},
            )
            .mappings()
            .first()
        )
        if not sess:
            return None

        expires_at = int(sess.get("expires_at") or 0)
        if expires_at <= now_ms():
            conn.execute(text("DELETE FROM sessions WHERE id = :id"), {"id": session_id})
            return None

        if not secrets_compare(token_h, str(sess.get("token_hash") or "")):
            # Token mismatch -> possible session theft
            conn.execute(text("DELETE FROM sessions WHERE id = :id"), {"id": session_id})
            return None

        # Update last seen, throttled to once per minute. The frontend polls the
        # API every ~3 seconds, so writing on every request would generate constant
        # bookkeeping writes; last_seen_at only needs coarse accuracy.
        last_seen_at = int(sess.get("last_seen_at") or 0)
        if now_ms() - last_seen_at > 60_000:
            conn.execute(
                text("UPDATE sessions SET last_seen_at = :ts WHERE id = :id"),
                {"ts": now_ms(), "id": session_id},
            )

        user = (
            conn.execute(
                text("SELECT * FROM users WHERE id = :user_id AND deleted = false LIMIT 1"),
                {"user_id": sess.get("user_id")},
            )
            .mappings()
            .first()
        )
        if not user:
            return None

        data = dict(user)
        data["session_id"] = session_id
        return data


def secrets_compare(a: str, b: str) -> bool:
    import hmac

    return hmac.compare_digest(a, b)


def current_user(request: Request) -> dict[str, Any]:
    user = _auth_user_from_cookie(request)
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    _claimed = str(request.headers.get("x-albayan-user") or "").strip()
    if _claimed and _claimed != str(user.get("id") or ""):
        # Another tab signed in as someone else: this tab's reads must not merge that account's rows
        raise HTTPException(status_code=401, detail="The signed-in account changed in another tab; sign in again")
    try:
        request.state.user_id = str(user.get("id") or "")
    except Exception:
        pass
    return user


def require_admin(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    if str(user.get("role") or "").lower() != "admin":
        raise HTTPException(status_code=403, detail="Admin only")
    return user


def audit(user_id: Optional[str], action: str, resource_type: str, resource_id: str, message: str, metadata: dict[str, Any] | None = None, *, conn: Any = None):
    meta = json_dumps(metadata or {})
    with (nullcontext(conn) if conn is not None else db_conn()) as conn:  # same transaction when the caller passes its connection
        conn.execute(
            text(
                """
                INSERT INTO audit_logs (id, ts, user_id, action, resource_type, resource_id, message, metadata_json)
                VALUES (:id, :ts, :user_id, :action, :resource_type, :resource_id, :message, :metadata_json)
                """
            ),
            {
                "id": new_id("audit"),
                "ts": now_ms(),
                # Cut to the column widths (db.py): PostgreSQL refuses a longer value (an unknown
                # 81+ character e-mail as a reset request's resource id was a 500).
                "user_id": str(user_id)[:80] if user_id is not None else None,
                "action": str(action or "")[:64],
                "resource_type": str(resource_type or "")[:64],
                "resource_id": str(resource_id or "")[:80],
                "message": message,
                "metadata_json": meta,
            },
        )


# Audit log retention: keep 365 days / 500,000 rows by default (the UI promises "keeps last 1 year")
AUDIT_LOG_RETENTION_DAYS = read_env_int("ALBAYAN_AUDIT_LOG_RETENTION_DAYS", 365)   # the UI promises "keeps last 1 year"
AUDIT_LOG_MAX_RECORDS = read_env_int("ALBAYAN_AUDIT_LOG_MAX_RECORDS", 500000)
# Money-history actions are never auto-deleted (closing a month, unlocking it, imports, restores, company money, old LYD ad debts priced or released, Ads Studio lifecycle and staff tests; P1-04).
# 'stop' is kept for every record type on purpose: agency ad stops reconcile spend too (privacy.html: 'stopping advertisements').
_AUDIT_KEEP_ACTIONS = "('close','unlock','cleanup','import','restore','company_coverage','legacyLydDebt','wallet_release','review','studio_setting','collision_repair','stop','withdraw','publish_status','stop_request','settle_override','contact_link','subscribe_smoke_test','ig_read_test','check_comments')"


def cleanup_old_audit_logs():
    """
    Clean up audit logs older than AUDIT_LOG_RETENTION_DAYS or exceeding AUDIT_LOG_MAX_RECORDS.
    Called periodically to prevent unbounded growth.
    """
    retention_ms = AUDIT_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000
    cutoff_ts = now_ms() - retention_ms

    with db_conn() as conn:
        result = conn.execute(
            text(f"DELETE FROM audit_logs WHERE ts < :cutoff AND action NOT IN {_AUDIT_KEEP_ACTIONS}"),
            {"cutoff": cutoff_ts}
        )
        deleted_by_age = result.rowcount if result else 0

        count_result = conn.execute(text("SELECT COUNT(*) as cnt FROM audit_logs")).first()
        total_count = count_result[0] if count_result else 0

        deleted_by_limit = 0
        if total_count > AUDIT_LOG_MAX_RECORDS:
            excess = total_count - AUDIT_LOG_MAX_RECORDS
            # Delete oldest excess records
            limit_result = conn.execute(
                text(f"""
                    DELETE FROM audit_logs
                    WHERE id IN (
                        SELECT id FROM audit_logs
                        WHERE action NOT IN {_AUDIT_KEEP_ACTIONS}
                        ORDER BY ts ASC
                        LIMIT :excess
                    )
                """),
                {"excess": excess}
            )
            deleted_by_limit = max(0, int(getattr(limit_result, "rowcount", 0) or 0))  # measured: kept actions may leave the excess in place

        if deleted_by_age > 0 or deleted_by_limit > 0:
            print(f"[albayan] Audit log cleanup: deleted {deleted_by_age} by age, {deleted_by_limit} by limit")
    if deleted_by_age or deleted_by_limit:  # the trail records its own trimming
        audit(None, "cleanup", "audit_logs", "startup", "Startup audit-log cleanup",
              {"deletedByAge": int(deleted_by_age), "deletedByLimit": int(deleted_by_limit), "retentionDays": AUDIT_LOG_RETENTION_DAYS})


def _project_entity_contacts_for_user(
    entity: dict[str, Any], user: dict[str, Any]
) -> dict[str, Any]:
    return redact_staff_identity(project_entity_contacts(  # P1-05: staff ids/names reach staff only
        project_financial_entity(entity),
        user_has_permission(user, "customers", "viewContacts"),
    ), user)


def _can_include_entity_media(
    user: dict[str, Any], entity_type: str, requested: bool = True
) -> bool:
    """Apply media-specific authorization in addition to record visibility."""
    return can_include_entity_media(
        entity_type,
        requested,
        user_has_permission(user, "ads", "viewPhotos"),
    )


def _project_entity_media_for_user(
    entity: dict[str, Any], user: dict[str, Any], requested: bool = True
) -> dict[str, Any]:
    entity_type = str(entity.get("type") or "")
    media_projected = _project_entity_media(
        entity, _can_include_entity_media(user, entity_type, requested)
    )
    projected = _project_entity_contacts_for_user(media_projected, user)
    # The row's own columns are the truth in a single-record reply too, as in list reads. A body
    # that carried "_deleted": true (any add or edit grant could send it) came back as sent: the
    # device that opened the record then hid a live receipt from its lists and totals.
    data = projected.get("data")
    if isinstance(data, dict) and entity.get("lastModified") is not None and "deleted" in entity:
        truth: dict[str, Any] = {"_deleted": bool(entity.get("deleted")), "_lastModified": int(entity["lastModified"])}
        if entity.get("createdAt") is not None:
            truth["_created"] = int(entity["createdAt"])
        projected = {**projected, "data": {**data, **truth}}
    return projected


def list_entities(
    entity_type: str,
    *,
    updated_since: int | None = None,
    limit: int = 500,
    offset: int = 0,
    include_deleted: bool = False,
    created_by: str | None = None,
    assigned_to: str | None = None,
    personal_user_id: str | None = None,
    referenced_customer_by: str | None = None,
    id_in: list[str] | None = None,
    before_created_at: int | None = None,
    before_id: str | None = None,
    after_last_modified: int | None = None,
    after_id: str | None = None,
    include_media: bool = True,
    ad_campaign_reviewer_scope: bool = False,
    campaign_owner_id: str | None = None,
) -> list[dict[str, Any]]:
    entity_type = sanitize_str(entity_type)[:40]
    if not entity_type:
        return []
    # A cursor past the database's bigint (?updated_since=999...9) was an unhandled OverflowError (500).
    _bigint = 9_223_372_036_854_775_807
    updated_since, before_created_at, after_last_modified = (
        None if value is None else max(0, min(int(value), _bigint))
        for value in (updated_since, before_created_at, after_last_modified)
    )
    # Keep the per-request payload bounded to avoid memory spikes on small containers (ECS/Fargate).
    # Clients should paginate with offset.
    requested_limit = max(1, min(int(limit), 1000))
    requested_offset = max(0, min(int(offset), 10_000_000))  # a huge OFFSET overflows the database's bigint (500)
    limit = requested_limit
    offset = requested_offset

    dialect = str(get_engine().dialect.name or "")
    if assigned_to is not None:
        assigned_to = sanitize_str(str(assigned_to))[:80] or None
    if personal_user_id is not None:
        personal_user_id = sanitize_str(str(personal_user_id))[:80] or None
    if referenced_customer_by is not None:
        referenced_customer_by = sanitize_str(str(referenced_customer_by))[:80] or None

    where = ["type = :type"]
    params: dict[str, Any] = {"type": entity_type}
    campaign_safe_statuses = ("Submitted", "Approved", "Rejected", "Stopped")
    campaign_status_expr = (
        "COALESCE(data_json::jsonb ->> 'status', 'Draft')"
        if dialect == "postgresql"
        else "COALESCE(json_extract(data_json, '$.status'), 'Draft')"
    )
    # Reviewer accounts may inspect submitted/reviewed requests, never a
    # customer's private Draft or in-progress Changes Requested revision.
    # Delta reads are handled below with redacted synthetic tombstones so a
    # status transition out of scope also removes a previously visible row.
    campaign_owner_uid = ""
    if ad_campaign_reviewer_scope:
        visible_status_sql = "'Submitted','Approved','Rejected','Stopped'"
        visible_sql = f"{campaign_status_expr} IN ({visible_status_sql})"
        if updated_since is not None:
            # Two visible -> private moves exist: Changes Requested, and the
            # owner's withdraw (Submitted -> Draft + withdrawnAt, P1-03). Delta
            # sync receives both as redacted tombstones. Brand-new Drafts never
            # enter the reviewer query at all (even ids and activity timestamps
            # are private).
            withdrawn_expr = (
                "data_json::jsonb ->> 'withdrawnAt'"
                if dialect == "postgresql"
                else "json_extract(data_json, '$.withdrawnAt')"
            )
            visible_sql = (
                f"({campaign_status_expr} IN ({visible_status_sql},'Changes Requested')"
                f" OR ({campaign_status_expr} = 'Draft' AND COALESCE({withdrawn_expr}, '') <> ''))"
            )
        campaign_owner_uid = sanitize_str(str(campaign_owner_id or ""))[:80]
        if campaign_owner_uid:
            # A customer must still see their OWN drafts. Everyone else only
            # ever sees the workflow-visible states.
            where.append(f"({visible_sql} OR created_by = :campaign_owner)")
            params["campaign_owner"] = campaign_owner_uid
        else:
            where.append(visible_sql)
    # For delta sync (updated_since), we intentionally include deleted rows as tombstones
    # so clients can remove them without requiring a full refresh.
    if not include_deleted and updated_since is None:
        where.append("deleted = false")
    if updated_since is not None:
        where.append("last_modified > :updated_since")
        # Delta-sync grace window: a write can commit slightly after a poll read
        # its cursor, so re-scan the last 15s each poll. applyServerDelta upserts
        # by id, so re-delivered records are idempotent — no missed writes.
        params["updated_since"] = max(0, int(updated_since) - 15000)
    if before_created_at is not None and before_id is not None:
        where.append(
            "(created_at < :before_created_at OR "
            "(created_at = :before_created_at AND id < :before_id))"
        )
        params["before_created_at"] = int(before_created_at)
        params["before_id"] = validate_entity_id(before_id)
        offset = 0
    if after_last_modified is not None and after_id is not None:
        where.append(
            "(last_modified > :after_last_modified OR "
            "(last_modified = :after_last_modified AND id > :after_id))"
        )
        params["after_last_modified"] = int(after_last_modified)
        params["after_id"] = validate_entity_id(after_id)
        offset = 0
    if created_by is not None:
        where.append("created_by = :created_by")
        params["created_by"] = created_by

    if assigned_to:
        json_delivery = (
            "(data_json::jsonb ->> 'deliveryPersonId')"
            if dialect == "postgresql"
            else "json_extract(data_json, '$.deliveryPersonId')"
        )
        where.append(f"{json_delivery} = :delivery_person_id")
        params["delivery_person_id"] = assigned_to

    if personal_user_id:
        if dialect == "postgresql":
            json_value = lambda key: f"(data_json::jsonb ->> '{key}')"
        else:
            json_value = lambda key: f"json_extract(data_json, '$.{key}')"
        if entity_type == "walletTransactions":
            where.append(
                f"({json_value('fromUserId')}=:personal_uid OR "
                f"{json_value('toUserId')}=:personal_uid)"
            )
        else:
            where.append(f"{json_value('userId')}=:personal_uid")
        params["personal_uid"] = personal_user_id

    if referenced_customer_by:
        if dialect == "postgresql":
            customer_expr = "(d.data_json::jsonb ->> 'customerId')"
            assigned_expr = "(d.data_json::jsonb ->> 'deliveryPersonId')"
        else:
            customer_expr = "json_extract(d.data_json, '$.customerId')"
            assigned_expr = "json_extract(d.data_json, '$.deliveryPersonId')"
        # Materialize only referenced IDs, not each delivery's full JSON body.
        # Unlike a correlated EXISTS, this membership set can be built once
        # per page instead of reparsing all deliveries for every customer.
        where.append(
            f"id IN (SELECT {customer_expr} FROM entities d "
            "WHERE d.type IN ('ads','receipts') AND d.deleted=false "
            f"AND {assigned_expr}=:referenced_delivery_uid)"
        )
        params["referenced_delivery_uid"] = referenced_customer_by

    if id_in is not None:
        # Safe bounded "IN" filter (used for delivery-scoped customer reads)
        clean_ids = [sanitize_str(str(x))[:80] for x in id_in if str(x or "").strip()]
        clean_ids = clean_ids[:1000]
        if not clean_ids:
            return []
        ph = []
        for i, cid in enumerate(clean_ids):
            k = f"id_{i}"
            ph.append(f":{k}")
            params[k] = cid
        where.append(f"id IN ({', '.join(ph)})")

    # ORDER BY: for full (non-delta) listing, order by an IMMUTABLE key so that
    # an edit committed mid-load cannot move a row across the OFFSET window and
    # cause a record to be skipped or duplicated. Delta queries keep
    # last_modified ordering (they re-scan by cursor and upsert idempotently).
    order_by = "last_modified ASC, id ASC" if updated_since is not None else "created_at DESC, id DESC"
    # Inline photos can be several megabytes per record. Removing them only
    # after SELECT/JSON decoding still lets an ordinary list/sync request
    # materialize hundreds of megabytes in the API process. Project all known
    # media fields out in the database and carry only their trustworthy count.
    media_sql_projection = (
        _inline_media_sql_projection(entity_type, dialect)
        if not include_media
        else None
    )
    media_projected = media_sql_projection is not None
    campaign_media_projected = entity_type == "adCampaignRequests" and media_projected
    campaign_reviewer_delta = (
        campaign_media_projected
        and ad_campaign_reviewer_scope
        and updated_since is not None
    )
    if media_projected:
        projected_json, media_count_expression = media_sql_projection
        if campaign_reviewer_delta:
            visible_campaign = (
                f"{campaign_status_expr} IN ('Submitted','Approved','Rejected','Stopped')"
            )
            if campaign_owner_uid:
                visible_campaign = f"({visible_campaign} OR created_by = :campaign_owner)"
            projected_json = (
                "CASE WHEN " + visible_campaign + " THEN " + projected_json +
                " ELSE '{}' END"
            )
        campaign_status_column = (
            f", {campaign_status_expr} AS campaign_status"
            if campaign_media_projected
            else ""
        )
        select_clause = (
            f"type, id, {projected_json} AS data_json, "
            "deleted, created_at, created_by, last_modified, "
            f"{media_count_expression} AS media_count"
            f"{campaign_status_column}"
        )
    else:
        select_clause = "*"
    sql = (
        f"SELECT {select_clause} FROM entities WHERE {' AND '.join(where)} "
        f"ORDER BY {order_by} LIMIT :limit OFFSET :offset"
    )
    params["limit"] = limit
    params["offset"] = offset

    with db_conn() as conn:
        rows = conn.execute(text(sql), params).mappings().all()
        out = []
        for r in rows:
            d = dict(r)
            reviewer_hidden = (
                campaign_reviewer_delta
                and str(d.get("campaign_status") or "Draft") not in campaign_safe_statuses
                and not (campaign_owner_uid and d.get("created_by") == campaign_owner_uid)
            )
            data = json_loads(d["data_json"]) or {}
            delivery_person_id = data.get("deliveryPersonId")
            # Inject server truth into record for frontend compatibility
            data["id"] = d["id"]
            data["_lastModified"] = int(d["last_modified"])
            data["_deleted"] = bool(d["deleted"])
            data["_created"] = int(d["created_at"])
            if d.get("created_by") is not None:
                data["createdBy"] = d.get("created_by")

            # If caller didn't request deleted records, but we're in delta mode,
            # return a minimal tombstone payload for deleted rows (defense-in-depth).
            if reviewer_hidden or (not include_deleted and bool(d["deleted"])):
                data = {
                    "id": d["id"],
                    "_lastModified": int(d["last_modified"]),
                    "_deleted": True,
                    "_created": int(d["created_at"]),
                }
                if d.get("created_by") is not None:
                    data["createdBy"] = d.get("created_by")
                if delivery_person_id is not None:
                    data["deliveryPersonId"] = delivery_person_id
            elif media_projected:
                # The database projection already removed the bytes.  Preserve
                # the same transport contract as _without_inline_media without
                # ever loading the media values into Python memory.
                data["_mediaOmitted"] = True
                data["_photoCount"] = max(0, int(d.get("media_count") or 0))
            elif not include_media:
                # Photos remain authoritative inside data_json, but normal
                # lists/live-sync only need a count. The full item endpoint is
                # the on-demand hydration path used by View Photos and Edit.
                data = _without_inline_media(entity_type, data)
            out.append(
                {
                    "id": d["id"],
                    "type": d["type"],
                    "deleted": bool(d["deleted"]) or reviewer_hidden,
                    "createdAt": int(d["created_at"]),
                    "createdBy": d.get("created_by"),
                    "lastModified": int(d["last_modified"]),
                    "data": data,
                }
            )
        return out


def get_entity(entity_type: str, entity_id: str) -> Optional[dict[str, Any]]:
    """
    Retrieve a single entity from the database.
    
    Args:
        entity_type: Collection name (e.g., 'receipts', 'ads', 'customers')
        entity_id: Unique identifier for the entity
    
    Returns:
        Entity dict with metadata (id, type, deleted, timestamps, data) or None if not found
    
    Note:
        - Returns even deleted entities (caller must filter)
        - data_json is automatically parsed into a Python dict
        - All timestamps are in milliseconds since epoch
    """
    with db_conn() as conn:
        row = (
            conn.execute(
                text("SELECT * FROM entities WHERE type = :type AND id = :id LIMIT 1"),
                {"type": entity_type, "id": entity_id},
            )
            .mappings()
            .first()
        )
        if not row:
            return None
        d = dict(row)
        data = json_loads(d["data_json"]) or {}
        # Match collection reads: the dedicated DB column is authoritative when
        # present. Imported history may only have data.createdBy when that
        # column is NULL, so leave the stored value intact in that case.
        if isinstance(data, dict) and d.get("created_by") is not None:
            data["createdBy"] = str(d["created_by"])
        return {
            "id": d["id"],
            "type": d["type"],
            "deleted": bool(d["deleted"]),
            "createdAt": int(d["created_at"]),
            "createdBy": d.get("created_by"),
            "lastModified": int(d["last_modified"]),
            "data": data,
        }


_PHONE_DIGIT_TRANSLATION = str.maketrans(
    "٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹",
    "01234567890123456789",
)


def _customer_phone_display(value: Any) -> str:
    """Read a phone from modern strings or older object-shaped entries."""
    if isinstance(value, dict):
        for key in ("number", "phone", "phoneNumber", "value"):
            candidate = sanitize_str(str(value.get(key) or ""), 80).strip()
            if candidate:
                return candidate
        return ""
    return sanitize_str(str(value or ""), 80).strip()


def _canonical_customer_phone(value: Any) -> str:
    """Canonical identity key, including equivalent Libyan mobile formats."""
    display = _customer_phone_display(value).translate(_PHONE_DIGIT_TRANSLATION)
    digits = re.sub(r"[^0-9]", "", display)
    if digits.startswith("00"):
        digits = digits[2:]
    if re.fullmatch(r"0218\d{8,9}", digits):
        digits = digits[1:]  # "0218 91…" spelling
    if digits.startswith("218"):
        national = digits[3:]
        if national.startswith("0"):
            national = national[1:]
        digits = f"218{national}"
    # 09XXXXXXXX, 9XXXXXXXX, +2189XXXXXXXX and 002189XXXXXXXX are one phone.
    if len(digits) == 10 and digits.startswith("09"):
        return f"218{digits[1:]}"
    if len(digits) == 9 and digits.startswith("9"):
        return f"218{digits}"
    if re.fullmatch(r"0[1-8]\d{7,8}", digits):
        return f"218{digits[1:]}"  # landlines: 021 333 4455 == +218 21 333 4455
    return digits if 7 <= len(digits) <= 15 else ""


def _customer_phone_candidates(data: Any) -> list[Any]:
    source = data if isinstance(data, dict) else {}
    values: list[Any] = []
    raw_phones = source.get("phones")
    if isinstance(raw_phones, list):
        values.extend(raw_phones)
    elif raw_phones not in (None, ""):
        values.append(raw_phones)
    for key in ("phone", "phoneNumber"):
        if source.get(key) not in (None, ""):
            values.append(source.get(key))
    return values


def _customer_phone_keys(data: Any) -> set[str]:
    return {
        key
        for key in (_canonical_customer_phone(value) for value in _customer_phone_candidates(data))
        if key
    }


CUSTOMER_PHONE_FIELDS = frozenset({"phones", "phone", "phoneNumber"})


def _collapse_customer_phone_entries(data: dict[str, Any]) -> dict[str, Any]:
    """Collapse aliases within phones[] while preserving the first display value."""
    raw = data.get("phones")
    if not isinstance(raw, list):
        return data
    seen: set[str] = set()
    collapsed: list[Any] = []
    for value in raw:
        display = _customer_phone_display(value)
        if not display:
            continue
        key = _canonical_customer_phone(value) or f"display:{display.casefold()}"
        if key in seen:
            continue
        seen.add(key)
        collapsed.append(value)
    data["phones"] = collapsed
    return data


def _normalize_customer_phone_storage(
    data: dict[str, Any], *, modern_authoritative: bool = False
) -> dict[str, Any]:
    """Normalize phones[] and retire scalar aliases when modern data is supplied."""
    data = _collapse_customer_phone_entries(data)
    if modern_authoritative:
        data.pop("phone", None)
        data.pop("phoneNumber", None)
    return data


def _add_hidden_contact_writes(upd: dict[str, Any], old_data: dict[str, Any]) -> None:
    """A writer without customers.viewContacts never received the stored phones or
    links, so what they type is ADDED to them: an edit form's one typed number used
    to replace every stored number. Stored scalars ride along in phones[]."""
    typed = _customer_phone_candidates(upd)
    for key in CUSTOMER_PHONE_FIELDS:
        upd.pop(key, None)
    if typed:
        upd["phones"] = _customer_phone_candidates(old_data) + typed
    if "profileLinks" in upd:
        stored, new = old_data.get("profileLinks"), upd["profileLinks"]
        links = list(stored) if isinstance(stored, list) else ([stored] if stored else [])
        for link in new if isinstance(new, list) else [new]:
            if link not in links:
                links.append(link)
        upd["profileLinks"] = links


def _lock_customer_phone_keys_conn(conn: Any, keys: set[str], *, postgres: bool) -> None:
    if not postgres:
        return
    for key in sorted(keys):
        conn.execute(
            text(
                "SELECT pg_advisory_xact_lock("
                "hashtextextended(CAST(:key AS text), 0)"
                ")"
            ),
            {"key": f"customerPhone:{key}"},
        )


def _validate_customer_phone_change_conn(
    conn: Any,
    customer_id: str,
    old_data: Any,
    new_data: Any,
    *,
    postgres: bool,
    activating: bool = False,
    phone_fields_touched: bool = False,
) -> None:
    """Reject only newly introduced collisions, grandfathering existing dirt."""
    old_keys = set() if activating else _customer_phone_keys(old_data)
    new_keys = _customer_phone_keys(new_data)
    if not new_keys and (activating or bool(old_keys) or phone_fields_touched):
        raise HTTPException(status_code=400, detail="At least one valid phone number is required")
    introduced = new_keys - old_keys
    if not introduced:
        return
    _lock_customer_phone_keys_conn(conn, introduced, postgres=postgres)
    rows = conn.execute(
        text(
            f"SELECT id, {json_field_sql('phones')} AS phones, {json_field_sql('phone')} AS phone, "
            f"{json_field_sql('phoneNumber')} AS phone_number FROM entities "
            "WHERE type='customers' AND deleted=false AND id<>:customer_id"
        ),
        {"customer_id": customer_id},
    ).mappings().all()
    for row in rows:  # only the phone fields travel, not every note the office ever typed
        raw_phones = row.get("phones")
        other = {"phone": row.get("phone"), "phoneNumber": row.get("phone_number"), "phones": json_loads_or_raw(raw_phones)}
        if introduced & _customer_phone_keys(other):
            # Intentionally omit the phone, customer id and customer name. This
            # remains safe even when the caller lacks customers.viewContacts.
            raise HTTPException(
                status_code=409,
                detail="This phone number is already linked to another customer",
            )


# Entity collections that reference a single customer via `customerId` and whose
# cards/lists surface the customer's name. `customerName` is denormalized onto
# these at creation (mirrors `createdByName`) so a role with receipts/ads view
# but WITHOUT the customers permission still sees who the record is for.
CUSTOMER_NAME_STAMP_TYPES = frozenset({"receipts", "ads"})


def _lookup_customer_display_name(conn: Any, customer_id: Any) -> str:
    """Authoritative customer NAME for the customerName denormalization stamp.

    Reads ONLY the display name from the customers table — never phone/contact
    fields, which stay gated by the contact projection. This is what makes the
    stamp spoof-proof in server mode: a client cannot label a record with an
    arbitrary customer name. Returns '' when the id is blank or the customer is
    absent so callers leave any existing value untouched (see createdByName).
    """
    cid = sanitize_str(str(customer_id or ""))[:80]
    if not cid:
        return ""
    row = conn.execute(
        text("SELECT data_json FROM entities WHERE type = 'customers' AND id = :id LIMIT 1"),
        {"id": cid},
    ).mappings().first()
    if not row:
        return ""
    cdata = json_loads(row.get("data_json") or "{}") or {}
    if not isinstance(cdata, dict):
        return ""
    name = cdata.get("name")
    if not isinstance(name, str) or not name.strip():
        return ""
    return sanitize_str(name)[:120]


def _customer_name_stamp(data: Any) -> str:
    """A customer's NAME as stamped on its receipts/ads ('' when blank)."""
    name = data.get("name") if isinstance(data, dict) else None
    return sanitize_str(name)[:120] if isinstance(name, str) and name.strip() else ""


def _lock_live_customer(conn: Any, customer_id: Any, *, postgres: bool) -> str:
    """Re-check a receipt/ad's customer INSIDE the write; returns its name stamp.

    _refuse_deleted_customer is an unlocked pre-check, so a delete or merge
    committing after it left the record on a deleted customer. FOR SHARE
    conflicts with the FOR UPDATE those take on the customer row: one waits and
    sees the other's result (SQLite: both hold _SQLITE_FINANCIAL_LOCK). Take it
    after the record's own row locks. '' when the id is blank or no row exists.
    """
    cid = sanitize_str(str(customer_id or ""))[:80]
    if not cid:
        return ""
    row = conn.execute(
        text("SELECT deleted, data_json FROM entities WHERE type='customers' AND id=:id LIMIT 1" + (" FOR SHARE" if postgres else "")),
        {"id": cid},
    ).mappings().first()
    if row is None:
        return ""
    if bool(row["deleted"]):
        raise HTTPException(status_code=409, detail=_merged_customer_detail(row) or "This customer was deleted; restore the customer first")
    return _customer_name_stamp(json_loads(row.get("data_json") or "{}"))


def upsert_entity(
    entity_type: str,
    entity_id: str,
    data: dict[str, Any],
    user_id: str,
    *,
    create_if_missing: bool = True,
    reject_existing: bool = False,
    auto_serial: bool = False,
) -> dict[str, Any]:
    """
    Create or update an entity in the database (atomic operation).
    
    Args:
        entity_type: Collection name (e.g., 'receipts', 'ads')
        entity_id: Unique identifier
        data: Entity data (will be sanitized)
        user_id: ID of user performing the operation
        create_if_missing: If True, creates new entity; if False, raises 404 for missing entities
    
    Returns:
        Saved entity with metadata (id, type, timestamps, data)
    
    Behavior:
        - If entity exists: Updates data_json and last_modified, preserves created_at/created_by
        - If entity missing and create_if_missing=True: Creates new entity
        - If entity missing and create_if_missing=False: Raises HTTP 404
        - Always sanitizes input data to prevent injection attacks
        - Sets server timestamp (_lastModified) to ensure consistency across clients
    
    Thread Safety:
        - Uses database transaction (atomic commit/rollback)
        - Safe for concurrent use from multiple processes/servers
    """
    now = now_ms()
    entity_type = sanitize_str(entity_type)[:40]
    entity_id = validate_entity_id(entity_id)
    if not entity_type or not entity_id:
        raise HTTPException(status_code=400, detail="Invalid entity id/type")

    clean = sanitize_json(data)
    if entity_type == "customers" and isinstance(clean, dict):
        clean = _normalize_customer_phone_storage(
            clean, modern_authoritative="phones" in clean
        )
    if entity_type == "receipts" and isinstance(clean, dict):
        clean = _normalize_receipt_number_fields(clean)
        _validate_receipt_number_fields(clean)
    # Force server timestamps for consistency
    clean["_lastModified"] = now

    postgres = str(get_engine().dialect.name or "") == "postgresql"
    entity_guard = nullcontext()
    if not postgres:
        if entity_type == "customers":
            entity_guard = _SQLITE_CUSTOMER_PHONE_LOCK
        elif entity_type == "receipts":
            entity_guard = _SQLITE_RECEIPT_NUMBER_LOCK
    with entity_guard, (nullcontext() if postgres or entity_type not in {"receipts", "ads", "dollarPurchases"} else _SQLITE_FINANCIAL_LOCK), db_conn() as conn:
        existing = (
            conn.execute(
                text(
                    "SELECT id, data_json, created_at, created_by, deleted FROM entities WHERE type = :type AND id = :id LIMIT 1" + (" FOR UPDATE" if postgres else "")
                ),
                {"type": entity_type, "id": entity_id},
            )
            .mappings()
            .first()
        )

        if existing:
            if reject_existing:
                raise HTTPException(status_code=409, detail="Record with this ID already exists")
            created_at = int(existing["created_at"])
            created_by = existing["created_by"]
            # DATA-INTEGRITY FIX: preserve the soft-delete flag on updates.
            # The UPDATE used to force deleted=false, so a PATCH arriving just
            # after a delete (easy with the 3s polling sync) silently
            # resurrected the record. Restores go through the dedicated admin
            # restore endpoint, and POST create refuses existing ids, so
            # nothing legitimate relied on this resurrection.
            deleted = bool(existing["deleted"])
            previous_data = json_loads(existing.get("data_json") or "{}") or {}
            if not isinstance(previous_data, dict):
                previous_data = {}
            # A closed accounting month is immutable. Check both the stored
            # business date and the replacement date so a full-document write
            # cannot move money into or out of a closed period.
            assert_financial_period_open(entity_type, previous_data, conn=conn)
            assert_financial_period_open(entity_type, clean, conn=conn)
            # Protected fields
            clean["id"] = entity_id
            clean["_deleted"] = deleted  # the column's state, never a flag the body carried
            clean["_created"] = clean.get("_created") or created_at
            clean["createdBy"] = clean.get("createdBy") or created_by
            # Denormalized creator display name: a full-document update from a
            # client that predates the createdByName stamp must not erase it —
            # this copy is what keeps "Created by" readable after the creator's
            # account is soft-deleted (see GET /api/users/tombstones).
            if not clean.get("createdByName"):
                _prev_data = json_loads(existing.get("data_json") or "{}") or {}
                if isinstance(_prev_data, dict) and _prev_data.get("createdByName"):
                    clean["createdByName"] = _prev_data["createdByName"]
            # Same protection for the denormalized customer name: a full-document
            # update that omits customerName (older client / import) must not
            # erase the stamp that keeps the customer readable for a role without
            # the customers permission. The live customer name still wins on read.
            if entity_type in CUSTOMER_NAME_STAMP_TYPES and not clean.get("customerName"):
                _prev_cust = json_loads(existing.get("data_json") or "{}") or {}
                if isinstance(_prev_cust, dict) and _prev_cust.get("customerName"):
                    clean["customerName"] = _prev_cust["customerName"]
            if entity_type in CUSTOMER_NAME_STAMP_TYPES and str(clean.get("customerId") or "") != str(previous_data.get("customerId") or ""):
                _moved_name = _lock_live_customer(conn, clean.get("customerId"), postgres=postgres)
                if _moved_name:  # moved to another customer: that customer's name, never the old one
                    clean["customerName"] = _moved_name
            if entity_type == "customers":
                _validate_customer_phone_change_conn(
                    conn,
                    entity_id,
                    json_loads(existing.get("data_json") or "{}") or {},
                    clean,
                    postgres=postgres,
                    phone_fields_touched=bool(CUSTOMER_PHONE_FIELDS & set(clean)),
                )
            if entity_type == "receipts" and not deleted:
                _validate_receipt_number_change_conn(
                    conn,
                    entity_id,
                    json_loads(existing.get("data_json") or "{}") or {},
                    clean,
                    postgres=postgres,
                )

            try:
                conn.execute(
                    text(
                        """
                        UPDATE entities
                        SET data_json = :data_json, last_modified = :last_modified, deleted = :deleted
                        WHERE type = :type AND id = :id
                        """
                    ),
                    {
                        "data_json": json_dumps(clean),
                        "last_modified": now,
                        "deleted": deleted,
                        "type": entity_type,
                        "id": entity_id,
                    },
                )
            except IntegrityError:
                # Postgres partial unique indexes on receipt numbers
                # (uq_receipts_* in add_jsonb_indexes.py) caught a duplicate
                # that raced past the application-level check.
                raise HTTPException(status_code=409, detail="Receipt number already exists")
        else:
            if not create_if_missing:
                raise HTTPException(status_code=404, detail="Not found")
            if auto_serial and entity_type == "receipts":
                # A taken auto number gets the next free one. Group lock before the customer's, as on PATCH.
                _issue_free_auto_serial_conn(conn, entity_id, clean, {}, postgres=postgres)
            created_at = now
            created_by = user_id
            deleted = False
            clean["id"] = entity_id
            clean["_deleted"] = False  # a new row is live whatever the body said
            clean["_created"] = clean.get("_created") or created_at
            # The ACTOR owns this stamp on a create. Honouring a client-supplied
            # createdBy let any account with an "add" grant attribute its record
            # to someone else (the name is then resolved from the users table,
            # so it read as genuine) — and an admin restore later copies that
            # value into the authoritative created_by column, which is what
            # ownership checks use. A legacy import path supplies its own
            # creator through admin_bulk_import, not through this route.
            clean["createdBy"] = created_by or clean.get("createdBy")
            assert_financial_period_open(entity_type, clean, conn=conn)
            # Stamp the creator's display name so the record keeps showing who
            # created it even after that user account is soft-deleted (deleted
            # users stop syncing to clients). The users table is authoritative
            # when the creator resolves to a real account — a client cannot
            # stamp someone else's name; otherwise a client-supplied stamp
            # (legacy import / local-mode history) is kept as-is.
            _creator_ref = str(clean.get("createdBy") or "")
            if _creator_ref:
                _creator_row = conn.execute(
                    text("SELECT name FROM users WHERE id = :id LIMIT 1"),
                    {"id": _creator_ref},
                ).mappings().first()
                if _creator_row and _creator_row.get("name"):
                    clean["createdByName"] = sanitize_str(str(_creator_row["name"]))[:120]
            if clean.get("createdByName") is not None and not isinstance(clean.get("createdByName"), str):
                clean.pop("createdByName", None)
            # Denormalize the customer's NAME (never phone/contact) from the
            # authoritative customers table so a receipts/ads-only role sees who
            # the record is for. Resolving from the table makes this spoof-proof:
            # a client-supplied customerName is overwritten when the customerId
            # resolves; otherwise a valid client string (legacy import) is kept.
            if entity_type in CUSTOMER_NAME_STAMP_TYPES:
                _cust_name = _lock_live_customer(conn, clean.get("customerId"), postgres=postgres)
                if _cust_name:
                    clean["customerName"] = _cust_name
                elif clean.get("customerName") is not None and not isinstance(clean.get("customerName"), str):
                    clean.pop("customerName", None)
            if entity_type == "customers":
                _validate_customer_phone_change_conn(
                    conn,
                    entity_id,
                    {},
                    clean,
                    postgres=postgres,
                    activating=True,
                )
            if entity_type == "receipts":
                _validate_receipt_number_change_conn(
                    conn,
                    entity_id,
                    {},
                    clean,
                    postgres=postgres,
                    activating=True,
                )

            try:
                conn.execute(
                    text(
                        """
                        INSERT INTO entities (type, id, data_json, deleted, created_at, created_by, last_modified)
                        VALUES (:type, :id, :data_json, false, :created_at, :created_by, :last_modified)
                        """
                    ),
                    {
                        "type": entity_type,
                        "id": entity_id,
                        "data_json": json_dumps(clean),
                        "created_at": created_at,
                        "created_by": created_by,
                        "last_modified": now,
                    },
                )
            except IntegrityError as e:
                # Two possible causes, both races past application checks:
                # - duplicate receipt number (unique indexes uq_receipts_*)
                # - duplicate primary key (two clients created the same id)
                if "uq_receipts" in str(e).lower():
                    raise HTTPException(status_code=409, detail="Receipt number already exists")
                raise HTTPException(status_code=409, detail="Record with this ID already exists")

    return {
        "id": entity_id,
        "type": entity_type,
        "deleted": bool(deleted),
        "createdAt": created_at,
        "createdBy": created_by,
        "lastModified": now,
        "data": clean,
    }


def patch_entity(
    entity_type: str,
    entity_id: str,
    updates: dict[str, Any],
    user_id: str,
    *,
    expected_last_modified: int | None = None,
    enforce_ad_campaign_quota: bool = True,
    ad_photo_actor: dict[str, Any] | None = None,
    additive_contacts: bool = False,
) -> dict[str, Any]:
    """
    Partially update an existing entity (merge semantics).
    
    Args:
        entity_type: Collection name
        entity_id: Entity identifier
        updates: Fields to update (will be merged with existing data)
        user_id: ID of user performing the update
    
    Returns:
        Updated entity with metadata
    
    Behavior:
        - Loads existing entity from database
        - Merges updates into existing data (dict.update semantics)
        - Protected fields (id, _created, createdBy, createdByName, customerName, createdAt, creatorId) cannot be changed
        - Raises HTTP 404 if entity doesn't exist
        - Updates last_modified timestamp automatically
    
    Security:
        - Input is sanitized via sanitize_json()
        - Protected fields are removed before merge
        - Uses database transaction for atomicity
    """
    entity_type = sanitize_str(entity_type)[:40]
    entity_id = validate_entity_id(entity_id)
    if not entity_type:
        raise HTTPException(status_code=400, detail="Invalid entity type")

    upd = sanitize_json(updates)
    if not isinstance(upd, dict):
        raise HTTPException(status_code=400, detail="Invalid update data")
    # Protected keys. createdByName is the creation-time stamp that keeps
    # "Created by" readable after the creator's account is deleted, and
    # customerName is the creation-time customer stamp that keeps a receipts/
    # ads-only role able to read who the record is for — a PATCH must never
    # rewrite either to someone else's name.
    for k in ["id", "_created", "_lastModified", "_deleted", "createdBy", "createdByName", "customerName", "createdAt", "creatorId"]:
        if k in upd:
            del upd[k]

    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = (
        nullcontext()
        if postgres
        else (_SQLITE_CUSTOMER_PHONE_LOCK if entity_type == "customers" else _SQLITE_ENTITY_PATCH_LOCK)
    )
    with guard:
        with (nullcontext() if postgres or entity_type not in {"receipts", "ads", "dollarPurchases"} else _SQLITE_FINANCIAL_LOCK), db_conn() as conn:
            lock_suffix = " FOR UPDATE" if postgres else ""
            row = conn.execute(
                text(
                    "SELECT type, id, data_json, deleted, created_at, created_by, last_modified "
                    "FROM entities WHERE type=:type AND id=:id LIMIT 1" + lock_suffix
                ),
                {"type": entity_type, "id": entity_id},
            ).mappings().first()
            if not row:
                raise HTTPException(status_code=404, detail="Not found")
            if bool(row["deleted"]):
                # A late PATCH must never mutate a tombstone (or turn a
                # submitted/deleted campaign into an inconsistent hidden row).
                # Restoration has its own audited Admin endpoint.
                raise HTTPException(status_code=409, detail="Cannot update a deleted record")

            baseline = int(row["last_modified"])
            if expected_last_modified is not None and baseline != int(expected_last_modified):
                raise HTTPException(status_code=409, detail="Conflict: record has changed")

            data = json_loads(row["data_json"]) or {}
            if not isinstance(data, dict):
                data = {}
            old_data = dict(data)
            if entity_type == "ads":
                refuse_lyd_rate_patch(old_data, upd)  # u1#3, on the locked row: a trusted rate would silently price an LYD-only debt
            if entity_type == "ads" and ad_photo_actor is not None:
                enforce_ad_photo_mutation_permissions(
                    upd, old_data,
                    can_upload=user_has_permission(ad_photo_actor, "ads", "uploadPhotos"),
                    can_view=user_has_permission(ad_photo_actor, "ads", "viewPhotos"),
                )
            protect_company_coverage_fields(entity_type, upd, old_data)
            if additive_contacts and entity_type == "customers":
                _add_hidden_contact_writes(upd, old_data)
            data.update(upd)
            if entity_type == "customers":
                data = _normalize_customer_phone_storage(
                    data, modern_authoritative="phones" in upd
                )
                _validate_customer_phone_change_conn(
                    conn,
                    entity_id,
                    old_data,
                    data,
                    postgres=postgres,
                    phone_fields_touched=bool(CUSTOMER_PHONE_FIELDS & set(upd)),
                )
            # Reject edits to a closed month, including attempts to change the
            # record date to escape (or enter) that month.
            assert_financial_period_open(entity_type, old_data, conn=conn)
            assert_financial_period_open(entity_type, data, conn=conn)
            if entity_type in CUSTOMER_NAME_STAMP_TYPES and str(data.get("customerId") or "") != str(old_data.get("customerId") or ""):
                _moved_name = _lock_live_customer(conn, data.get("customerId"), postgres=postgres)
                if _moved_name:  # moved to another customer: that customer's name, never the old one
                    data["customerName"] = _moved_name
            modified = max(now_ms(), baseline + 1)
            data["id"] = entity_id
            data["_created"] = data.get("_created") or int(row["created_at"])
            data["_lastModified"] = modified
            if row.get("created_by") is not None:
                data["createdBy"] = str(row["created_by"])
            else:
                data.pop("createdBy", None)

            if entity_type == "adCampaignRequests" and enforce_ad_campaign_quota:
                owner_id = str(row.get("created_by") or data.get("createdBy") or "")
                _ad_campaign_lock_owner_conn(conn, owner_id, postgres=postgres)
                _enforce_ad_campaign_owner_quota_conn(
                    conn,
                    owner_id,
                    data,
                    excluding_id=entity_id,
                    creating=False,
                )

            try:
                result = conn.execute(
                    text(
                        "UPDATE entities SET data_json=:data_json, last_modified=:modified "
                        "WHERE type=:type AND id=:id AND last_modified=:baseline"
                    ),
                    {
                        "data_json": json_dumps(data),
                        "modified": modified,
                        "type": entity_type,
                        "id": entity_id,
                        "baseline": baseline,
                    },
                )
            except IntegrityError:
                if entity_type == "customers":
                    raise HTTPException(
                        status_code=409,
                        detail="This phone number is already linked to another customer",
                    )
                raise HTTPException(status_code=409, detail="Receipt number already exists")
            if result.rowcount != 1:
                raise HTTPException(status_code=409, detail="Conflict: record has changed")

            return {
                "id": entity_id,
                "type": entity_type,
                "deleted": bool(row["deleted"]),
                "createdAt": int(row["created_at"]),
                "createdBy": row.get("created_by"),
                "lastModified": modified,
                "data": data,
            }


def get_entity_meta(entity_type: str, entity_id: str) -> Optional[dict[str, Any]]:
    with db_conn() as conn:
        row = (
            conn.execute(
                text(
                    "SELECT id, type, deleted, created_at, created_by, last_modified FROM entities WHERE type = :type AND id = :id LIMIT 1"
                ),
                {"type": entity_type, "id": entity_id},
            )
            .mappings()
            .first()
        )
        if not row:
            return None
        return dict(row)


def soft_delete_entity(
    entity_type: str, entity_id: str, user_id: str, *, expected_last_modified: int | None = None
):
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    with (nullcontext() if postgres else _SQLITE_ENTITY_PATCH_LOCK), db_conn() as conn:
        exists = (
            conn.execute(
                text("SELECT id,data_json,deleted,last_modified FROM entities WHERE type = :type AND id = :id LIMIT 1" + (" FOR UPDATE" if postgres else "")),
                {"type": entity_type, "id": entity_id},
            )
            .mappings()
            .first()
        )
        if not exists:
            raise HTTPException(status_code=404, detail="Not found")
        refuse_plan_catalog_delete(entity_type, exists)  # the plan catalog has its own route (server/store_guards.py)
        baseline = int(exists["last_modified"])
        if expected_last_modified is not None and (baseline != int(expected_last_modified) or bool(exists["deleted"])):
            raise HTTPException(status_code=409, detail="Conflict: record has changed")
        if not bool(exists["deleted"]):
            assert_financial_period_open(entity_type, json_loads(exists.get("data_json") or "{}") or {}, conn=conn)
        stamp = max(now_ms(), baseline + 1)
        result = conn.execute(
            text("UPDATE entities SET deleted = true, last_modified = :ts WHERE type = :type AND id = :id AND last_modified = :baseline"),
            {"ts": stamp, "type": entity_type, "id": entity_id, "baseline": baseline},
        )
        if result.rowcount != 1:
            raise HTTPException(status_code=409, detail="Conflict: record has changed")
    return stamp


# The interactive API docs and the OpenAPI schema describe every route, body
# field and idempotency namespace. They are a development aid, not a public
# page: outside debug mode they do not exist.
app = FastAPI(
    title="Albayan Server",
    version=APP_VERSION,
    docs_url="/docs" if DEBUG_MODE else None,
    redoc_url="/redoc" if DEBUG_MODE else None,
    openapi_url="/openapi.json" if DEBUG_MODE else None,
)


from .startup_support import init_db_with_retry as _init_db_with_retry_impl
from .health import build_health_router
from .startup_support import install_validation_handler as _install_validation_handler
from .startup_support import refuse_sqlite_in_production as _refuse_sqlite_in_production
from .startup_support import request_size_refusal as _request_size_refusal, request_size_needs_session as _request_size_needs_session, request_nul_refusal as _request_nul_refusal
from .startup_support import safe_exception_text as _safe_exception_text

_install_validation_handler(app)

# PERFORMANCE: Enable gzip compression for JSON/text responses.
# This reduces payload sizes for large collections (receipts/ads/customers) and helps under load.
from starlette.middleware.gzip import GZipMiddleware
app.add_middleware(GZipMiddleware, minimum_size=1024)


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception):
    """
    Return a JSON error payload for unexpected 500s so the frontend can display a real reason
    (instead of a generic 'Request failed'), and so operators can correlate with server logs.
    """
    err_id = new_id("err")
    request_id = getattr(request.state, "request_id", "unknown")
    try:
        # BEST PRACTICE: Include request ID in error logs for better tracing
        print(f"[albayan] unhandled_error_id={err_id} request_id={request_id} type={type(exc).__name__} msg={_safe_exception_text(exc)}")
        print("".join(traceback.format_tb(exc.__traceback__)) + f"{type(exc).__name__}: {_safe_exception_text(exc)}")
    except Exception:
        pass
    # This handler runs OUTSIDE the middleware chain, so nothing else will add
    # the browser defences or record the failure: a 500 used to be the one
    # reply carrying no CSP, no nosniff and no no-store, and it never reached
    # the monitor, so the error-rate alert could not fire on real crashes.
    try:
        from .monitoring import observe_request
        observe_request(500, 0)
    except Exception:
        pass
    try:
        print(json_dumps({
            "ts": now_ms(), "type": "access", "request_id": request_id,
            "method": request.method, "path": request.url.path, "status": 500,
            "error_id": err_id,
        }))
    except Exception:
        pass
    # SECURITY: In production, don't leak exception details to clients
    # Keep response safe and short; avoid leaking large stack traces to clients.
    if DEBUG_MODE:
        safe_msg = sanitize_str(str(exc)).replace("\n", " ").replace("\r", " ")[:240]
        response = JSONResponse(
            {"detail": f"Internal error ({err_id}): {type(exc).__name__}: {safe_msg}"},
            status_code=500,
        )
    else:
        # Production: return generic error without details
        response = JSONResponse(
            {"detail": f"Internal error ({err_id}). Please contact support."},
            status_code=500,
        )
    try:
        set_security_headers(request, response)
        response.headers["X-Request-ID"] = str(request_id)
    except Exception:
        pass
    return response


def _bootstrap_first_admin_if_empty():
    """
    Optional one-time bootstrap for first deployment.

    If the database has ZERO users, and the following env vars are set:
      - ALBAYAN_BOOTSTRAP_ADMIN_EMAIL
      - ALBAYAN_BOOTSTRAP_ADMIN_PASSWORD
    then create the first Admin user automatically.

    This avoids needing to exec into the container for initial setup.
    """
    email = (os.getenv("ALBAYAN_BOOTSTRAP_ADMIN_EMAIL") or "").strip()  # normalize_signin_email lower-cases it, after its own checks
    password = os.getenv("ALBAYAN_BOOTSTRAP_ADMIN_PASSWORD") or ""
    name = (os.getenv("ALBAYAN_BOOTSTRAP_ADMIN_NAME") or "Admin").strip() or "Admin"

    if not email or not password:
        return
    try:  # the API's EmailStr rule: an admin stored under any other address could never sign in
        email = normalize_signin_email(email)
    except ValueError:
        print("[albayan] Bootstrap admin skipped: ALBAYAN_BOOTSTRAP_ADMIN_EMAIL is not a valid sign-in email")
        return

    try:
        with db_conn() as conn:
            count = conn.execute(text("SELECT COUNT(*) FROM users WHERE deleted = false")).scalar()
            if int(count or 0) > 0:
                return
            if weak_password_reason(password, email, name):
                print("[albayan] Bootstrap admin skipped: ALBAYAN_BOOTSTRAP_ADMIN_PASSWORD is too easy to guess "
                      "(a common password, a simple sequence, only a few digits, or the account's own name). Set a stronger one.")
                return

            pw = hash_password(password, iterations=PBKDF2_ITERATIONS_DEFAULT)
            now = now_ms()
            user_id = new_id("user")

            conn.execute(
                text(
                    """
                    INSERT INTO users (
                      id, name, email, role, permissions_json,
                      password_hash, password_salt, password_algo, password_iterations,
                      deleted, created_at, created_by, last_modified
                    )
                    VALUES (
                      :id, :name, :email, 'Admin', :permissions_json,
                      :password_hash, :password_salt, :password_algo, :password_iterations,
                      false, :created_at, :created_by, :last_modified
                    )
                    """
                ),
                {
                    "id": user_id,
                    "name": sanitize_str(name),
                    "email": email,
                    "permissions_json": json_dumps({}),
                    "password_hash": pw.hash_hex,
                    "password_salt": pw.salt_hex,
                    "password_algo": pw.algo,
                    "password_iterations": pw.iterations,
                    "created_at": now,
                    "created_by": user_id,
                    "last_modified": now,
                },
            )
        # Avoid logging secrets; just confirm bootstrap happened.
        print(f"[albayan] Bootstrapped first admin user: {email}")
    except Exception as e:
        # Fail closed-ish: if bootstrap fails, server still starts; you can create admin manually later.
        print(f"[albayan] Bootstrap admin skipped/failed: {type(e).__name__}")


def backfill_settle_rowless_driver_receipts() -> int:
    return _settle_rowless_driver_receipts(
        open_transaction=db_conn,
        row_batches=_financial_active_row_batches,
        row_data=_financial_row_data,
        financial_due_total=_financial_due_total,
        patch_receipt=_financial_patch_receipt_atomic,
    )
def backfill_repair_legacy_unpaid_receipt_overgrowth() -> dict[str, int]:
    return _run_unpaid_receipt_backfill(
        open_transaction=db_conn, sqlite_guard=_SQLITE_FINANCIAL_LOCK,
        ctx_factory=_unpaid_receipt_growth_ctx,
    )


def backfill_normalize_legacy_unpaid_receipt_payment_plans() -> dict[str, int]:
    return _run_unpaid_payment_plan_backfill(
        open_transaction=db_conn, sqlite_guard=_SQLITE_FINANCIAL_LOCK, ctx_factory=_unpaid_receipt_growth_ctx,
    )
def _run_page_name_backfill_quietly() -> None:
    """Thread body for the boot page-name pass: never lets an exception escape."""
    try:
        from .meta_ads import backfill_placeholder_page_names
        backfill_placeholder_page_names()
    except Exception as e:
        print(f"[albayan] page-name backfill failed: {type(e).__name__}: {_safe_exception_text(e)}")


def _init_db_with_retry(attempts: int = 10, delay_seconds: float = 3.0) -> None:
    _init_db_with_retry_impl(init_db, attempts=attempts, delay_seconds=delay_seconds)


@app.on_event("startup")
def _startup():
    _ensure_minified_script()
    _refuse_sqlite_in_production(str(get_database_url()), debug_mode=DEBUG_MODE)  # before any database work
    _init_db_with_retry()
    print(f"[albayan] boot: release={RELEASE_SHA} dialect={get_engine().dialect.name} trust_proxy={os.getenv('ALBAYAN_TRUST_PROXY_HEADERS', '')!r} "
          f"cookie_secure={os.getenv('ALBAYAN_COOKIE_SECURE', 'auto')!r} debug={DEBUG_MODE} backup_key={backup_key_state()}")
    _bootstrap_first_admin_if_empty()

    # Ensure query indexes exist (Postgres only; both are idempotent via
    # IF NOT EXISTS and no-ops on SQLite). Previously these were manual
    # scripts that were easy to forget after a fresh deployment, leaving
    # receipt/delivery lookups as sequential scans.
    try:
        from .create_indexes import create_performance_indexes
        from .add_jsonb_indexes import add_jsonb_indexes
        create_performance_indexes()
        add_jsonb_indexes()
    except Exception as e:
        print(f"[albayan] Index creation skipped/failed: {type(e).__name__}: {_safe_exception_text(e)}")

    # BEST PRACTICE: Clean up expired sessions on startup
    try:
        with db_conn() as conn:
            result = conn.execute(
                text("DELETE FROM sessions WHERE expires_at <= :now"),
                {"now": now_ms()}
            )
            if result.rowcount > 0:
                print(f"[albayan] Cleaned up {result.rowcount} expired sessions")
    except Exception as e:
        print(f"[albayan] Session cleanup failed: {_safe_exception_text(e)}")

    # Clean up old audit logs to prevent unbounded growth
    try:
        cleanup_old_audit_logs()
    except Exception as e:
        print(f"[albayan] Audit log cleanup failed: {_safe_exception_text(e)}")

    # Denormalize customerName onto legacy receipts/ads so a receipts/ads-only
    # role can read the customer's name. Idempotent — a no-op once complete.
    try:
        backfill_customer_names(_SQLITE_FINANCIAL_LOCK)
        backfill_relink_baselines(_SQLITE_FINANCIAL_LOCK)
        backfill_covered_settled_receipts(_SQLITE_FINANCIAL_LOCK)
    except Exception as e:
        print(f"[albayan] customerName backfill failed: {_safe_exception_text(e)}")

    # Zero-click healing: settle rowless driver-linked ads on receipts that
    # were already Paid before the paid cascade learned this shape.
    try:
        backfill_settle_rowless_driver_receipts()
    except Exception as e:
        print(f"[albayan] rowless settlement backfill failed: {_safe_exception_text(e)}")

    # Normalize the one proven legacy pseudo-payment shape before debt
    # reconciliation.  Otherwise the reconciliation correctly refuses to
    # touch a Not Paid receipt that still appears to contain collected money.
    # Both passes are repair conveniences and must never make boot unhealthy.
    try:
        backfill_normalize_legacy_unpaid_receipt_payment_plans()
    except Exception as e:
        print(f"[albayan] unpaid payment-plan backfill failed: {_safe_exception_text(e)}")
    try:
        backfill_repair_legacy_unpaid_receipt_overgrowth()
    except Exception as e:
        print(f"[albayan] unpaid receipt overgrowth backfill failed: {_safe_exception_text(e)}")

    # Give placeholder-named Meta pages their real Facebook name (bounded;
    # also re-runs inside the Meta background worker). On a daemon thread:
    # boot must NEVER block on Facebook's network timeouts — a synchronous
    # call could hold health probes hostage and crash-loop the container.
    try:
        threading.Thread(
            target=_run_page_name_backfill_quietly,
            name="albayan-page-name-backfill",
            daemon=True,
        ).start()
    except Exception as e:
        print(f"[albayan] page-name backfill failed: {_safe_exception_text(e)}")


@app.on_event("shutdown")
def _shutdown():
    """Stop the writers before closing what they write to (their own hooks run later and find them stopped)."""
    for _stop in (stop_operations_worker, stop_meta_ads_worker, stop_social_studio_worker):
        try:
            _stop()
        except Exception as e:
            print(f"[albayan] worker stop failed: {_safe_exception_text(e)}")
    try:
        engine = get_engine()
        engine.dispose()
        print("[albayan] Database connections closed gracefully")
    except Exception as e:
        print(f"[albayan] Shutdown error: {_safe_exception_text(e)}")


# SECURITY FIX: Request size limiting to prevent DoS attacks
@app.middleware("http")
async def limit_request_size(request: Request, call_next):
    """Refuse a NUL in the address, and oversized or unsized write bodies before they are read (startup_support)."""
    refusal = _request_nul_refusal(request) or _request_size_refusal(request, cookie_name=COOKIE_NAME)
    if refusal is not None:
        return refusal
    if _request_size_needs_session(request, cookie_name=COOKIE_NAME):
        from fastapi.concurrency import run_in_threadpool
        try:
            valid = await run_in_threadpool(lambda: _auth_user_from_cookie(request) is not None)
        except Exception:
            valid = True  # a database hiccup is not a sign-in problem; the route reports it itself
        if not valid:
            return JSONResponse({"detail": "Sign in before sending a request this large"}, status_code=401)
    return await call_next(request)


# CORS Configuration - Allow cross-origin requests for frontend (only when explicitly configured)
# SECURITY: Never use wildcard origins with credentials.
#
# IMPORTANT: Albayan typically serves the frontend from the same origin as the API, so CORS is not
# required for normal operation. If you host the frontend separately (different domain/port),
# set ALBAYAN_CORS_ORIGINS="https://yourdomain.com,https://www.yourdomain.com".
#
# MOBILE APP SUPPORT: Capacitor/Ionic apps use capacitor:// or ionic:// schemes.
# These are automatically added to allowed origins for mobile app connectivity.
CORS_ORIGINS_ENV = os.getenv("ALBAYAN_CORS_ORIGINS", "").strip()
if not CORS_ORIGINS_ENV:
    if DEBUG_MODE:
        # Development default (safe fallback)
        CORS_ORIGINS_ENV = "http://localhost:8000,http://127.0.0.1:8000"
    else:
        # Production safe default: no cross-origin access (same-origin works without CORS middleware)
        # Keep startup logs ASCII-safe. Some Windows service/console setups use
        # a legacy code page and would crash the whole server while encoding
        # the previous warning emoji.
        print("[albayan] WARNING: ALBAYAN_CORS_ORIGINS is not set; CORS middleware disabled (same-origin only).")
        CORS_ORIGINS_ENV = ""

CORS_ORIGINS = [origin.strip() for origin in CORS_ORIGINS_ENV.split(",") if origin.strip()]

# Always add Capacitor/Ionic mobile app origins for iOS/Android app support
MOBILE_APP_ORIGINS = [
    "capacitor://localhost",   # iOS WebView
    "ionic://localhost",
    "https://localhost",       # Android WebView (androidScheme: 'https' in capacitor.config.json)
]
for mobile_origin in MOBILE_APP_ORIGINS:
    if mobile_origin not in CORS_ORIGINS:
        CORS_ORIGINS.append(mobile_origin)

if CORS_ORIGINS:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=CORS_ORIGINS,  # Explicit origins only (never "*")
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        # Allow tracing headers from web + Capacitor apps
        allow_headers=["Content-Type", "Authorization", "X-Request-ID", "X-Client-Platform", "X-Albayan-User"],  # Specific headers only
        expose_headers=["X-Request-ID"],  # Specific headers only
    )


@app.middleware("http")
async def security_headers(request: Request, call_next):
    return await apply_security_headers(
        request, call_next, origin_secrets=ORIGIN_SECRETS,
        origin_bypass_paths=ORIGIN_BYPASS_PATHS, origin_secret_header=ORIGIN_SECRET_HEADER,
    )


# OBSERVABILITY: Request ID + access logging (outermost user middleware).
# - Accepts incoming X-Request-ID from the client (sanitized), otherwise generates one.
# - Echoes X-Request-ID in ALL responses for log correlation.
# - Logs method/path/status/duration/user_id so we can debug refresh storms + slow endpoints.
@app.middleware("http")
async def request_context_and_logging(request: Request, call_next):
    import re
    import time

    started = time.time()

    # Prefer client-provided request id for end-to-end correlation, but sanitize strictly.
    incoming = (request.headers.get("X-Request-ID") or "").strip()
    if incoming and re.fullmatch(r"[A-Za-z0-9._:-]{6,64}", incoming):
        request_id = incoming
    else:
        request_id = str(uuid.uuid4())[:12]

    request.state.request_id = request_id

    response: Response = await call_next(request)

    # Always expose request id
    try:
        response.headers["X-Request-ID"] = request_id
    except Exception:
        pass

    # Structured access log (stdout -> CloudWatch on ECS)
    try:
        duration_ms = int((time.time() - started) * 1000)
        status_code = int(getattr(response, "status_code", 0) or 0)
        from .monitoring import observe_request

        # Container and platform health probes are not user traffic; counting
        # them diluted the error rate the alert watches.
        if not request.url.path.startswith("/api/health"):
            observe_request(status_code, duration_ms)
        user_id = getattr(request.state, "user_id", None)
        # Use the same hardened trust boundary as authentication rate limits.
        # Forwarded headers are ignored unless proxy trust is explicitly on.
        ip = _client_ip(request)
        if request.url.path.startswith("/api/health") and status_code < 400:
            return response  # thousands of probe lines a day say nothing
        print(
            json.dumps(
                {
                    "ts": now_ms(),
                    "type": "access",
                    "request_id": request_id,
                    "method": request.method,
                    "path": request.url.path,
                    "status": status_code,
                    "duration_ms": duration_ms,
                    "user_id": str(user_id) if user_id else None,
                    "ip": ip,
                },
                ensure_ascii=False,
                separators=(",", ":"),
            )
        )
    except Exception:
        pass

    return response


def _asset_version(path: Path) -> str:
    """
    Short cache-busting version for a static asset, derived from the file's
    mtime and size. Changes whenever the file changes, stable otherwise.
    """
    try:
        st = path.stat()
        return f"{st.st_mtime_ns:x}{st.st_size:x}"[-16:]
    except Exception:
        return "0"


def _select_script_source() -> Path:
    """
    Always the real bundle. Never script.min.js — see _ensure_minified_script:
    rjsmin corrupts nested template literals, and preferring the minified file
    "when it is newer" meant the container ALWAYS served the corrupted copy.
    """
    return SCRIPT_PATH


# Long-lived caching for correctly-versioned asset URLs. index.html itself is
# always no-store, and it references script.js/style.css with ?v=<version>, so
# a deploy changes the URLs and clients/CDNs fetch the new files immediately.
_ASSET_CACHE_HEADERS = {"Cache-Control": "public, max-age=31536000, immutable"}
_NO_STORE_HEADERS = {
    "Cache-Control": "no-store, max-age=0",
    "Pragma": "no-cache",
    "Expires": "0",
}


def _serve_versioned_index() -> Response:
    """Return the SPA shell with cache-safe URLs for every entry route."""
    if not INDEX_PATH.exists():
        raise HTTPException(status_code=500, detail="index.html not found")
    # Inject cache-busting versions into the asset URLs at serve time. The file
    # on disk stays unversioned so static serving (Capacitor www/, npx serve)
    # keeps working unchanged.
    try:
        html = INDEX_PATH.read_text(encoding="utf-8")
        script_v = _asset_version(_select_script_source())
        style_v = _asset_version(STYLE_PATH)
        html = html.replace('src="script.js"', f'src="script.js?v={script_v}"')
        html = html.replace('href="style.css"', f'href="style.css?v={style_v}"')
        # Version the bundled assets the same way (fonts, tailwind, lucide).
        for asset in (
            "fonts.css", "tailwind.css", "lucide.min.js", "workspace-layout.css",
            "ads-workspace.css", "operations-workspace.css", "management-workspace.css",
        ):
            attr = "src" if asset.endswith(".js") else "href"
            v = _asset_version(ASSETS_DIR / asset)
            html = html.replace(
                f'{attr}="assets/{asset}"', f'{attr}="assets/{asset}?v={v}"'
            )
        return HTMLResponse(html, headers=_NO_STORE_HEADERS)
    except Exception:
        # Fail open: serve the file as-is (unversioned assets fall back to no-store).
        return FileResponse(str(INDEX_PATH), headers=_NO_STORE_HEADERS)


@app.get("/")
def serve_index(request: Request):
    return _serve_versioned_index()


app.include_router(build_health_router(APP_VERSION, RELEASE_SHA))  # /api/health, /ready, /live (server/health.py)


@app.get("/api/admin/data-integrity")
def admin_data_integrity(admin: dict[str, Any] = Depends(require_admin)):
    """Run a read-only relationship/duplicate audit without returning PII."""
    from .data_integrity import scan_database

    return scan_database(issue_limit=200)


# ==========================================
# DEBUG TELEMETRY (DEV ONLY)
# ==========================================
@app.get("/api/_debug/ping")
def debug_ping(request: Request):
    """
    Minimal debug endpoint to confirm the browser is reaching this server.
    Writes a NDJSON event via the host-side ingest server.
    
    Note: Only enabled when ALBAYAN_DEBUG_MODE=true
    """
    if not DEBUG_MODE:
        raise HTTPException(status_code=404, detail="Not found")
    # Also print to server logs so we can confirm requests even if NDJSON is not cleared/visible.
    try:
        print(
            "[albayan] debug_ping host=%s origin=%s ua=%s"
            % (
                str(request.headers.get("host") or "")[:80],
                str(request.headers.get("origin") or "")[:120],
                str(request.headers.get("user-agent") or "")[:120],
            )
        )
    except Exception:
        pass
    # Also return minimal debug info so the user can visually confirm they hit the right server.
    return JSONResponse(
        {
            "ok": True,
            "host": str(request.headers.get("host") or "")[:80],
            "origin": str(request.headers.get("origin") or "")[:120],
            "ua": str(request.headers.get("user-agent") or "")[:160],
            "ts": now_ms(),
        },
        headers={
            "Cache-Control": "no-store, max-age=0",
            "Pragma": "no-cache",
            "Expires": "0",
        },
    )


@app.get("/api/_debug/probe")
def debug_probe(request: Request):
    """
    Tiny debug HTML page to confirm:
    - the device can reach this server
    - JS can successfully call /api/_debug/telemetry (same-origin)
    - UA/host are visible without needing console access
    
    Note: Only enabled when ALBAYAN_DEBUG_MODE=true
    """
    if not DEBUG_MODE:
        raise HTTPException(status_code=404, detail="Not found")
    try:
        print(
            "[albayan] debug_probe host=%s ua=%s"
            % (
                str(request.headers.get("host") or "")[:80],
                str(request.headers.get("user-agent") or "")[:120],
            )
        )
    except Exception:
        pass
    # Keep the page extremely small and cache-busted.
    html = f"""<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Albayan Debug Probe</title></head>
<body style="font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace; padding: 16px;">
<h3>Albayan Debug Probe</h3>
<pre id="out">loading...</pre>
<p>
  <a id="open-app" href="/" style="display:none; padding:10px 14px; border:1px solid #333; border-radius:8px; text-decoration:none;">
    Open Albayan App
  </a>
</p>
<script>
(() => {{
  const out = document.getElementById('out');
  const openApp = document.getElementById('open-app');
  const now = Date.now();
  const payload = {{
    sessionId: 'debug-session',
    runId: 'audit-pre',
    hypothesisId: 'H-PROBE',
    location: 'server/main.py:debug_probe(html)',
    message: 'probe',
    data: {{
      origin: String(location.origin || '').slice(0,120),
      host: String(location.host || '').slice(0,120),
      ua: String(navigator.userAgent || '').slice(0,160),
    }},
    timestamp: now,
  }};
  const state = {{ openedAt: now, ua: payload.data.ua, host: payload.data.host, origin: payload.data.origin }};
  Promise.all([
    fetch('/api/_debug/ping?src=probe&ts=' + now, {{ cache: 'no-store' }}).then(r => r.json()).then(j => (state.ping = j)).catch(e => (state.pingErr = String(e))),
    fetch('/api/_debug/telemetry', {{ method: 'POST', headers: {{ 'Content-Type': 'application/json' }}, body: JSON.stringify(payload) }}).then(r => r.json()).then(j => (state.telemetry = j)).catch(e => (state.telemetryErr = String(e))),
  ]).finally(() => {{
    out.textContent = JSON.stringify(state, null, 2);
    try {{
      if (openApp) openApp.style.display = 'inline-block';
    }} catch (_) {{}}
  }});
}})();
</script>
</body>
</html>"""
    return HTMLResponse(
        content=html,
        headers={
            "Cache-Control": "no-store, max-age=0",
            "Pragma": "no-cache",
            "Expires": "0",
        },
    )


@app.post("/api/_debug/telemetry")
def debug_telemetry(request: Request, payload: dict[str, Any]):
    """
    Same-origin debug telemetry endpoint.

    Why it exists:
    - Browser-to-ingest requests can be blocked by CSP/mixed-content/privacy extensions.
    - This endpoint is same-origin, then the server forwards the event to the local ingest server
      (running on the host) via host.docker.internal.

    Security:
    - Requires same-origin request (CSRF protection).
    - Truncates fields and drops non-dict data to reduce abuse risk.
    - Intended for local/dev troubleshooting only.
    
    Note: Only enabled when ALBAYAN_DEBUG_MODE=true
    """
    if not DEBUG_MODE:
        raise HTTPException(status_code=404, detail="Not found")
    # Print a tiny line to docker logs so we can confirm the browser is hitting telemetry at all.
    try:
        print(
            "[albayan] debug_telemetry host=%s origin=%s ua=%s"
            % (
                str(request.headers.get("host") or "")[:80],
                str(request.headers.get("origin") or "")[:120],
                str(request.headers.get("user-agent") or "")[:120],
            )
        )
    except Exception:
        pass
    require_same_origin(request)
    try:
        # Minimal shape enforcement + truncation (avoid PII; our client logs should already exclude it)
        safe = {
            "sessionId": str(payload.get("sessionId") or "")[:64],
            "runId": str(payload.get("runId") or "")[:64],
            "hypothesisId": str(payload.get("hypothesisId") or "")[:32],
            "location": str(payload.get("location") or "")[:180],
            "message": str(payload.get("message") or "")[:240],
            "data": payload.get("data") if isinstance(payload.get("data"), dict) else {},
            "timestamp": int(payload.get("timestamp") or now_ms()),
        }
        # Surface the event in server logs (visible via docker logs / journalctl).
        print("[albayan] debug_telemetry event: %s" % json.dumps(safe, ensure_ascii=False)[:2000])
    except Exception:
        # Never break the app because of debug telemetry.
        pass
    return {"ok": True}


@app.get("/script.js")
def serve_script(request: Request):
    src = _select_script_source()
    if not src.exists():
        raise HTTPException(status_code=500, detail="script.js not found")
    # Cache aggressively only when the URL carries the current version
    # (injected by serve_index); any other request stays uncached for freshness.
    v = request.query_params.get("v")
    headers = _ASSET_CACHE_HEADERS if v and v == _asset_version(src) else _NO_STORE_HEADERS
    return FileResponse(str(src), media_type="application/javascript", headers=headers)


def _serve_lazy_bundle(request: Request, name: str):
    # A lazy bundle's loader reuses the MAIN bundle's ?v= (all bundles rebuild
    # together on every deploy), so cache-match against that version.
    bundle_path = PROJECT_ROOT / name
    if not bundle_path.exists():
        raise HTTPException(status_code=500, detail="Bundle unavailable")
    v = request.query_params.get("v")
    expected = _asset_version(_select_script_source())
    if v and v != expected:
        # Never cached: the same URL must answer the real bundle again if this build comes back (a rollback).
        return Response(_STALE_BUILD_SCRIPT, media_type="application/javascript", headers=_NO_STORE_HEADERS)
    headers = _ASSET_CACHE_HEADERS if v and v == expected else _NO_STORE_HEADERS
    return FileResponse(str(bundle_path), media_type="application/javascript", headers=headers)


@app.get("/studio.js")
def serve_studio_script(request: Request):
    return _serve_lazy_bundle(request, "studio.js")


@app.get("/studio-staff.js")
def serve_studio_staff_script(request: Request):
    return _serve_lazy_bundle(request, "studio-staff.js")


@app.get("/studio-pages.js")
def serve_studio_pages_script(request: Request):
    return _serve_lazy_bundle(request, "studio-pages.js")


@app.get("/clothes.js")
def serve_clothes_script(request: Request):
    return _serve_lazy_bundle(request, "clothes.js")


@app.get("/admin-tools.js")
def serve_admin_tools_script(request: Request):
    return _serve_lazy_bundle(request, "admin-tools.js")


@app.get("/meta-tools.js")
def serve_meta_tools_script(request: Request):
    return _serve_lazy_bundle(request, "meta-tools.js")


@app.get("/style.css")
def serve_style(request: Request):
    if not STYLE_PATH.exists():
        raise HTTPException(status_code=500, detail="style.css not found")
    v = request.query_params.get("v")
    headers = _ASSET_CACHE_HEADERS if v and v == _asset_version(STYLE_PATH) else _NO_STORE_HEADERS
    return FileResponse(str(STYLE_PATH), media_type="text/css", headers=headers)


_ASSET_MEDIA_TYPES = {
    ".css": "text/css",
    ".js": "application/javascript",
    ".woff2": "font/woff2",
    # PWA assets (manifest + icons) served from assets/.
    ".png": "image/png",
    ".webmanifest": "application/manifest+json",
}


# Every bundled asset and font name; anything else (a 300-character name made
# is_file() raise ENAMETOOLONG: an unhandled 500) is simply not found.
_ASSET_NAME_RE = re.compile(r"[A-Za-z0-9._-]{1,128}")


def _serve_asset_file(path: Path, request: Request, always_cache: bool = False):
    """Serve one bundled asset with strict name validation done by the caller."""
    try:
        found = path.is_file()
    except (OSError, ValueError):  # a name the filesystem cannot hold is no file here
        found = False
    if not found:
        raise HTTPException(status_code=404, detail="Not found")
    media = _ASSET_MEDIA_TYPES.get(path.suffix.lower())
    if media is None:
        raise HTTPException(status_code=404, detail="Not found")
    v = request.query_params.get("v")
    if always_cache or (v and v == _asset_version(path)):
        headers = _ASSET_CACHE_HEADERS
    else:
        # Unversioned request: cache briefly so direct hits stay fresh-ish.
        headers = {"Cache-Control": "public, max-age=3600"}
    return FileResponse(str(path), media_type=media, headers=headers)


@app.get("/privacy")
def serve_privacy():
    """Public privacy policy — the URL app stores require for listings."""
    if not PRIVACY_PATH.exists():
        raise HTTPException(status_code=404, detail="Not found")
    return FileResponse(
        str(PRIVACY_PATH),
        media_type="text/html",
        headers={"Cache-Control": "public, max-age=3600"},
    )


@app.get("/delete-account")
def serve_delete_account():
    """Public, sign-in-free instructions for requesting account deletion."""
    if not DELETE_ACCOUNT_PATH.exists():
        raise HTTPException(status_code=404, detail="Not found")
    return FileResponse(
        str(DELETE_ACCOUNT_PATH),
        media_type="text/html",
        headers={"Cache-Control": "public, max-age=3600"},
    )


@app.get("/assets/{filename}")
def serve_asset(filename: str, request: Request):
    # Only plain filenames — no separators, no traversal.
    if "/" in filename or "\\" in filename or ".." in filename or not _ASSET_NAME_RE.fullmatch(filename):
        raise HTTPException(status_code=404, detail="Not found")
    return _serve_asset_file(ASSETS_DIR / filename, request)


@app.get("/assets/fonts/{filename}")
def serve_asset_font(filename: str, request: Request):
    if "/" in filename or "\\" in filename or ".." in filename or not _ASSET_NAME_RE.fullmatch(filename):
        raise HTTPException(status_code=404, detail="Not found")
    # Font files have content-unique names (from Google's CDN), so they are
    # safe to cache forever even without a version parameter.
    return _serve_asset_file(ASSETS_DIR / "fonts" / filename, request, always_cache=True)


@app.post("/api/auth/login", response_model=LoginResponse)
def login(payload: LoginRequest, request: Request):
    require_same_origin(request)

    allowed, wait_ms = _rate_check(request, str(payload.email))
    if not allowed:
        wait_seconds = max(1, int(wait_ms / 1000))
        wait_minutes = max(1, wait_seconds // 60)
        # Return a proper 429 with Retry-After header for clients to respect
        raise HTTPException(
            status_code=429, 
            detail=f"Too many login attempts. Please wait {wait_minutes} minute(s) before trying again.",
            headers={"Retry-After": str(wait_seconds)}
        )

    user = _get_user_by_email(str(payload.email))
    if not user:
        # SECURITY: burn the same PBKDF2 cost as the known-email path so response
        # time does not reveal whether this email has an account.
        verify_password(
            str(payload.password),
            _DUMMY_PASSWORD_HASH.hash_hex,
            _DUMMY_PASSWORD_HASH.salt_hex,
            _DUMMY_PASSWORD_HASH.algo,
            _DUMMY_PASSWORD_HASH.iterations,
        )
        # Helpful setup hint (safe, local-first): if there are ZERO users, the server isn't initialized yet.
        # Avoid leaking exact user counts; only disclose the "empty" case.
        try:
            with db_conn() as conn:
                n = conn.execute(text("SELECT COUNT(*) FROM users WHERE deleted = false")).scalar()
            if int(n or 0) == 0:
                raise HTTPException(
                    status_code=503,
                    detail="Server not initialized (no users). Create the first admin: docker compose exec albayan python -m server.create_admin --email YOUR_EMAIL --name Admin",
                )
        except HTTPException:
            raise
        except Exception:
            pass
        raise HTTPException(status_code=401, detail="Invalid email or password")

    if not verify_password(
        payload.password,
        user["password_hash"],
        user["password_salt"],
        user["password_algo"],
        user["password_iterations"],
    ):
        raise HTTPException(status_code=401, detail="Invalid email or password")

    # Keep existing accounts compatible while raising their password work
    # factor after the next successful authentication.
    if not upgrade_password_hash_after_login(user, str(payload.password)):
        # Another request changed the password after we verified it. Do not
        # create a fresh session from credentials that may just have been reset.
        raise HTTPException(status_code=409, detail="Account changed during login. Please try again.")

    # "Remember me": schema-validated strict boolean; True selects the long
    # server-side session lifetime, anything else keeps the standard one.
    remember_me = payload.rememberMe is True
    session_lifetime_ms = SESSION_REMEMBER_DURATION_MS if remember_me else SESSION_DURATION_MS
    session_id, token = _create_session(
        user["id"], request, duration_ms=session_lifetime_ms, verified_user=user
    )
    cookie_val = new_session_cookie_value(session_id, token)

    resp = JSONResponse(content=LoginResponse(user=user_row_to_public(user)).model_dump())
    # The packaged mobile apps call the API cross-origin (their WebView origin
    # is capacitor://localhost or https://localhost), and browsers/WebViews do
    # not send SameSite=Lax cookies on cross-site requests. For logins coming
    # from a trusted app origin, issue the cookie with SameSite=None (requires
    # Secure). Web logins keep the stricter Lax cookie.
    login_origin = request.headers.get("origin") or ""
    is_mobile_app_login = login_origin in MOBILE_APP_ORIGINS
    resp.set_cookie(
        COOKIE_NAME,
        cookie_val,
        httponly=True,
        secure=True if is_mobile_app_login else _cookie_secure_for(request),
        samesite="none" if is_mobile_app_login else "lax",
        max_age=int(session_lifetime_ms / 1000),
        path="/",
    )

    # Reset rate limit on successful login so user isn't penalized for previous failed attempts
    from .rate_limiter import reset_rate_limit
    login_email = str(payload.email).lower()
    reset_rate_limit(f"login:{_rate_key(request, login_email)}")
    reset_rate_limit(f"login:email:{login_email}")

    audit(
        user["id"],
        "login",
        "auth",
        user["id"],
        f"User {user['email']} logged in",
        {"rememberMe": remember_me, "sessionLifetimeMs": session_lifetime_ms, "ip": _client_ip(request)},  # a known address (auth_limits)
    )
    return resp


@app.get("/api/auth/needs-setup")
def needs_setup(request: Request):
    """Public: does this server still need its first admin?

    Lets the login page show a 'create first admin' option up-front instead
    of only after a failed login. Reveals no more than the login 503 already
    does (whether the server is initialized) — never any user data."""
    with db_conn() as conn:
        n = conn.execute(text("SELECT COUNT(*) FROM users WHERE deleted = false")).scalar()
    setup_enabled = len(SETUP_TOKEN) >= 16
    return {
        "needsSetup": int(n or 0) == 0 and setup_enabled,
        "setupEnabled": setup_enabled,
    }


@app.post("/api/auth/setup-admin", response_model=LoginResponse)
def setup_admin(payload: SetupAdminRequest, request: Request):
    """Create the FIRST admin from the browser and log them in.

    Guarded so it is a one-time bootstrap only: if any non-deleted user
    already exists, it returns 409 and does nothing. This lets a fresh
    server be initialized without shell access, replacing the
    `python -m server.create_admin` step, while never becoming a way to
    add admins after the first one.
    """
    require_same_origin(request)

    # Cheap already-initialized guard first: after bootstrap this endpoint is
    # permanently inert and does not consume any rate-limit bucket.
    with db_conn() as conn:
        existing_count = conn.execute(
            text("SELECT COUNT(*) FROM users WHERE deleted = false")
        ).scalar()
    if int(existing_count or 0) > 0:
        raise HTTPException(status_code=409, detail="Server already initialized. Use normal login.")

    # Browser setup is disabled unless the operator supplied a strong one-time
    # secret out of band. Fresh deployments can always use create_admin or the
    # bootstrap environment variables instead.
    if len(SETUP_TOKEN) < 16:
        raise HTTPException(
            status_code=503,
            detail="Browser setup is disabled. Configure ALBAYAN_SETUP_TOKEN or use the admin CLI.",
        )

    allowed, wait_ms = _setup_rate_check(request)
    if not allowed:
        wait_seconds = max(1, int(wait_ms / 1000))
        raise HTTPException(
            status_code=429,
            detail="Too many setup attempts. Please wait and try again.",
            headers={"Retry-After": str(wait_seconds)},
        )
    submitted_token = str(payload.setupToken or "")
    if not secrets.compare_digest(submitted_token.encode("utf-8"), SETUP_TOKEN.encode("utf-8")):
        raise HTTPException(status_code=403, detail="Invalid setup token")

    email = signin_email_or_400(payload.email)  # the stored form must itself be a valid sign-in address
    name = (payload.name or "").strip() or "Admin"
    password = payload.password or ""
    if len(password) < 8:
        raise HTTPException(status_code=400, detail="Password must be at least 8 characters")
    require_strong_password(password, email, name)  # the first Admin least of all gets "12345678"

    now = now_ms()
    user_id = new_id("user")

    with db_conn() as conn:
        # Cheap already-initialized guard FIRST — return 409 before spending any
        # CPU on PBKDF2 so a flood against an initialized server stays cheap.
        existing = conn.execute(
            text("SELECT COUNT(*) FROM users WHERE deleted = false")
        ).scalar()
        if int(existing or 0) > 0:
            raise HTTPException(status_code=409, detail="Server already initialized. Use normal login.")

        # Atomic one-time guard against a TOCTOU race: two concurrent bootstraps
        # (different emails) could both pass the COUNT above under READ COMMITTED
        # and both insert an admin. A fixed-PK sentinel row makes them collide —
        # only one INSERT wins; the loser gets IntegrityError -> 409 and its whole
        # transaction (admin included) rolls back. Works on Postgres and SQLite.
        try:
            conn.execute(
                text(
                    "INSERT INTO entities (type, id, data_json, deleted, created_at, created_by, last_modified) "
                    "VALUES ('_bootstrap', 'singleton', '{}', false, :now, NULL, :now)"
                ),
                {"now": now},
            )
        except IntegrityError:
            raise HTTPException(status_code=409, detail="Server already initialized. Use normal login.")

        # We are the sole bootstrapper — safe to spend the KDF cost now.
        pw = hash_password(password, iterations=PBKDF2_ITERATIONS_DEFAULT)
        conn.execute(
            text(
                """
                INSERT INTO users (
                  id, name, email, role, permissions_json,
                  password_hash, password_salt, password_algo, password_iterations,
                  deleted, created_at, created_by, last_modified
                )
                VALUES (
                  :id, :name, :email, 'Admin', :permissions_json,
                  :password_hash, :password_salt, :password_algo, :password_iterations,
                  false, :created_at, :created_by, :last_modified
                )
                """
            ),
            {
                "id": user_id,
                "name": name,
                "email": email,
                "permissions_json": json_dumps({}),  # Admin gets all permissions server-side
                "password_hash": pw.hash_hex,
                "password_salt": pw.salt_hex,
                "password_algo": pw.algo,
                "password_iterations": pw.iterations,
                "created_at": now,
                "created_by": user_id,
                "last_modified": now,
            },
        )

    user = _get_user_by_email(email)
    if not user:
        raise HTTPException(status_code=500, detail="Admin creation failed")

    session_id, token = _create_session(user["id"], request, verified_user=user)
    cookie_val = new_session_cookie_value(session_id, token)
    resp = JSONResponse(content=LoginResponse(user=user_row_to_public(user)).model_dump())
    login_origin = request.headers.get("origin") or ""
    is_mobile_app_login = login_origin in MOBILE_APP_ORIGINS
    resp.set_cookie(
        COOKIE_NAME,
        cookie_val,
        httponly=True,
        secure=True if is_mobile_app_login else _cookie_secure_for(request),
        samesite="none" if is_mobile_app_login else "lax",
        max_age=int(SESSION_DURATION_MS / 1000),
        path="/",
    )
    audit(user["id"], "setup_admin", "auth", user["id"], f"First admin {email} created via setup", {})
    return resp


@app.post("/api/auth/logout")
def logout(request: Request, user: dict[str, Any] = Depends(current_user)):
    require_same_origin(request)
    cookie_val = request.cookies.get(COOKIE_NAME)
    parsed = parse_session_cookie_value(cookie_val or "")
    if parsed:
        session_id, _ = parsed
        with _auth_mutation_guard(), db_conn() as conn:
            _auth_lock_user_conn(conn, str(user["id"]))
            conn.execute(text("DELETE FROM sessions WHERE id=:id"), {"id": session_id})
            # An unredeemed browser-to-app login must not revive a logged-out
            # browser's access. Other existing device sessions stay signed in.
            conn.execute(text("DELETE FROM app_logins WHERE user_id=:uid"), {"uid": user["id"]})

    resp = JSONResponse(content={"ok": True})
    resp.delete_cookie(COOKIE_NAME, path="/", httponly=True, secure=_cookie_secure_for(request),
                       samesite="none" if _is_trusted_app_origin(request.headers.get("origin") or "") else "lax")
    audit(user.get("id"), "logout", "auth", str(user.get("id")), "User logged out", {})
    return resp


@app.get("/api/auth/me", response_model=UserPublic)
def me(user: dict[str, Any] = Depends(current_user)):
    return user_row_to_public(user)


@app.post("/api/auth/password-change")
def change_password(body: ChangePasswordRequest, request: Request, user: dict[str, Any] = Depends(current_user)):
    require_same_origin(request)

    # SECURITY FIX: Rate limit password change attempts to prevent brute force
    from .rate_limiter import check_rate_limit, reset_rate_limit
    
    # Rate limit based on user ID + IP for additional protection
    ip = _client_ip(request)
    key = f"pwchange:{user['id']}:{_rate_subject(ip)}"
    allowed, _, retry_after_ms = check_rate_limit(key, max_attempts=5, window_ms=15*60*1000)
    if not allowed:
        audit(str(user.get("id")), "password_change_blocked", "auth", str(user.get("id")), "Password change rate limited", {"ip": ip})
        wait_seconds = max(1, int((retry_after_ms or (15 * 60 * 1000)) / 1000))
        wait_minutes = max(1, wait_seconds // 60)
        raise HTTPException(
            status_code=429,
            detail=f"Too many password change attempts. Please wait {wait_minutes} minute(s) and try again.",
            headers={"Retry-After": str(wait_seconds)},
        )

    # Verify current password
    if not verify_password(
        body.currentPassword,
        user["password_hash"],
        user["password_salt"],
        user["password_algo"],
        int(user["password_iterations"]),
    ):
        # SECURITY: Log failed current password verification (potential session theft detection)
        audit(str(user.get("id")), "password_change_failed", "auth", str(user.get("id")), "Current password verification failed", {"ip": ip})
        # 403, not 401: the session is still valid, and every client build reads a 401 as "signed out".
        raise HTTPException(status_code=403, detail="Invalid current password")
    
    # Reset rate limit on successful current password verification
    reset_rate_limit(key)

    require_strong_password(body.newPassword, user.get("email"), user.get("name"))
    now = now_ms()
    pw = hash_password(body.newPassword, iterations=PBKDF2_ITERATIONS_DEFAULT)
    user_id = str(user.get("id"))
    with _auth_mutation_guard(), db_conn() as conn:
        current = _auth_lock_user_conn(conn, user_id)
        if not current or not _auth_password_snapshot_matches(current, user):
            raise HTTPException(status_code=409, detail="Account changed. Sign in again before changing your password.")
        conn.execute(
            text(
                """
                UPDATE users
                SET password_hash = :password_hash,
                    password_salt = :password_salt,
                    password_algo = :password_algo,
                    password_iterations = :password_iterations,
                    last_modified = :last_modified
                WHERE id = :id
                """
            ),
            {
                "password_hash": pw.hash_hex,
                "password_salt": pw.salt_hex,
                "password_algo": pw.algo,
                "password_iterations": pw.iterations,
                "last_modified": now,
                "id": user_id,
            },
        )

        # Revoke every old proof of access, not just established sessions.
        _revoke_user_credentials_conn(conn, user_id)

    audit(user_id, "password_change", "auth", user_id, "User changed password (forced logout)", {})
    
    # Delete session cookie to force re-authentication
    resp = JSONResponse(content={"ok": True, "requires_reauth": True})
    resp.delete_cookie(COOKIE_NAME, path="/", httponly=True, secure=_cookie_secure_for(request),
                       samesite="none" if _is_trusted_app_origin(request.headers.get("origin") or "") else "lax")
    return resp


@app.post("/api/auth/password-reset/request")
def password_reset_request(body: PasswordResetRequest, request: Request):
    require_same_origin(request)

    allowed, wait_ms = _reset_rate_check(request, str(body.email))
    if not allowed:
        raise HTTPException(status_code=429, detail=f"Too many attempts. Try again in {int(wait_ms/1000)}s",
                            headers={"Retry-After": str(max(1, int((wait_ms or 0) / 1000)))})

    email = str(body.email).lower()
    user = _get_user_by_email(email)

    # Always return ok to avoid account enumeration.
    if not user:
        # No audit row: anyone can send these without signing in, and enough of them would
        # push the real history (logins, permission changes) out of the capped audit log.
        return {"ok": True}

    token = secrets.token_urlsafe(32)
    token_hash = hash_token(token)
    now = now_ms()
    expires = now + PASSWORD_RESET_TOKEN_MS
    ip = _client_ip(request)[:80]  # VARCHAR(80)
    ua = request.headers.get("user-agent")

    with _auth_mutation_guard(), db_conn() as conn:
        current = _auth_lock_user_conn(conn, str(user["id"]))
        if (
            not current
            or not _auth_password_snapshot_matches(current, user)
            or str(current.get("email") or "").lower() != email
        ):
            # A rotation/deletion after the initial lookup must not mint an
            # outstanding reset token from the old account state.
            return {"ok": True}
        # Clean up old tokens for this user + expired tokens
        # BEST PRACTICE: Atomic cleanup - combine into single query to prevent race condition
        conn.execute(
            text("DELETE FROM password_resets WHERE expires_at <= :now OR used_at IS NOT NULL OR user_id = :user_id"),
            {"now": now, "user_id": user["id"]}
        )

        conn.execute(
            text(
                """
                INSERT INTO password_resets (id, user_id, token_hash, created_at, expires_at, used_at, ip, user_agent)
                VALUES (:id, :user_id, :token_hash, :created_at, :expires_at, NULL, :ip, :user_agent)
                """
            ),
            {
                "id": new_id("pwreset"),
                "user_id": user["id"],
                "token_hash": token_hash,
                "created_at": now,
                "expires_at": expires,
                "ip": ip,
                "user_agent": ua,
            },
        )

    audit(user["id"], "password_reset_request", "auth", user["id"], "Password reset requested", {"email": email})

    resp: dict[str, Any] = {"ok": True}
    # Dev/testing only: optionally return the reset code in the response.
    if DEBUG_MODE and PASSWORD_RESET_DEV_RETURN_CODE:
        resp["resetCode"] = token
    return resp


@app.post("/api/auth/password-reset/confirm")
def password_reset_confirm(body: PasswordResetConfirmRequest, request: Request):
    require_same_origin(request)

    # SECURITY: Validate token format and length (secrets.token_urlsafe(32) produces ~43 char tokens)
    token = sanitize_str(body.token)[:256]
    if not token:
        raise HTTPException(status_code=400, detail="Invalid or expired reset code")
    # Validate token length (should be reasonable for URL-safe base64)
    if len(token) < 20 or len(token) > 100:
        raise HTTPException(status_code=400, detail="Invalid or expired reset code")
    # Validate token contains only URL-safe characters
    if not all(c.isalnum() or c in '-_' for c in token):
        raise HTTPException(status_code=400, detail="Invalid or expired reset code")

    token_hash = hash_token(token)
    # Confirm attempts are isolated by peer IP and the one-way token hash.
    # Never feed a pseudo-email into _reset_rate_check: that creates one global
    # account bucket an attacker can exhaust for every user.
    allowed, wait_ms = _reset_confirm_rate_check(request, token_hash)
    if not allowed:
        raise HTTPException(status_code=429, detail=f"Too many attempts. Try again in {int(wait_ms/1000)}s")
    now = now_ms()
    # Reject random well-formed tokens before paying the deliberately expensive
    # PBKDF2 cost. This is only a cheap capability lookup (the response remains
    # the same generic 400); the conditional claim below is still the atomic
    # source of truth if two valid confirms race.
    with db_conn() as conn:
        plausible = conn.execute(
            text(
                "SELECT user_id FROM password_resets WHERE token_hash=:token_hash "
                "AND used_at IS NULL AND expires_at>:now LIMIT 1"
            ),
            {"token_hash": token_hash, "now": now},
        ).mappings().first()
    if not plausible:
        raise HTTPException(status_code=400, detail="Invalid or expired reset code")
    require_strong_password(body.newPassword)  # the code stays usable: the person picks another password
    # PBKDF2 is deliberately expensive. Do it before taking the database lock,
    # then atomically claim the one-shot token and change the password in the
    # same transaction. The conditional UPDATE guarantees exactly one winner.
    pw = hash_password(body.newPassword, iterations=PBKDF2_ITERATIONS_DEFAULT)
    with _auth_mutation_guard():
        with db_conn() as conn:
            user_id = str(plausible["user_id"])
            if not _auth_lock_user_conn(conn, user_id):
                raise HTTPException(status_code=400, detail="Invalid or expired reset code")
            now = now_ms()
            row = (
                conn.execute(
                    text(
                        "SELECT id, user_id FROM password_resets "
                        "WHERE token_hash=:token_hash LIMIT 1"
                    ),
                    {"token_hash": token_hash},
                )
                .mappings()
                .first()
            )
            if not row:
                raise HTTPException(status_code=400, detail="Invalid or expired reset code")

            claimed = conn.execute(
                text(
                    "UPDATE password_resets SET used_at=:used_at "
                    "WHERE id=:id AND used_at IS NULL AND expires_at>:now"
                ),
                {"used_at": now, "now": now, "id": row["id"]},
            )
            if claimed.rowcount != 1:
                raise HTTPException(status_code=400, detail="Invalid or expired reset code")

            user_id = str(row.get("user_id"))
            updated = conn.execute(
                text(
                    """
                    UPDATE users
                    SET password_hash = :password_hash,
                        password_salt = :password_salt,
                        password_algo = :password_algo,
                        password_iterations = :password_iterations,
                        last_modified = :last_modified
                    WHERE id = :id AND deleted=false
                    """
                ),
                {
                    "password_hash": pw.hash_hex,
                    "password_salt": pw.salt_hex,
                    "password_algo": pw.algo,
                    "password_iterations": pw.iterations,
                    "last_modified": now,
                    "id": user_id,
                },
            )
            if updated.rowcount != 1:
                raise HTTPException(status_code=400, detail="Invalid or expired reset code")
            _revoke_user_credentials_conn(conn, user_id)

    audit(user_id, "password_reset", "auth", user_id, "Password reset via token", {})
    return {"ok": True}


# ==========================================
# SYSTEM-BROWSER APP LOGIN (Phase 2)
# ==========================================
# The packaged iOS/Android apps do not collect credentials in the WebView.
# Instead they open the hosted login page in the phone's REAL browser with a
# PKCE-style challenge; after the user signs in there, the authenticated web
# session calls /handoff to mint a one-time code, redirects to
# albayan://auth?code=...&state=..., and the app calls /exchange with the
# original verifier to obtain its own session cookie.

_APP_LOGIN_TOKEN_CHARS_RE = re.compile(r"^[A-Za-z0-9._~-]+$")


def _valid_app_login_token(value: str, min_len: int = 20, max_len: int = 256) -> bool:
    return (
        min_len <= len(value) <= max_len
        and bool(_APP_LOGIN_TOKEN_CHARS_RE.fullmatch(value))
    )


@app.post("/api/auth/app-login/handoff")
def app_login_handoff(
    body: AppLoginHandoffRequest,
    request: Request,
    user: dict[str, Any] = Depends(current_user),
):
    """Mint a one-time app-login code for the signed-in web user.

    The code is returned ONCE in plaintext (it immediately leaves for the
    app via the albayan:// deep link) and stored hashed. It is bound to the
    SHA-256 challenge supplied by the app, so only the app holding the
    matching verifier can redeem it — a leaked/phished code alone is useless.
    """
    require_same_origin(request)

    allowed, wait_ms = _app_handoff_rate_check(request, str(user.get("id") or ""))
    if not allowed:
        wait_seconds = max(1, int(wait_ms / 1000))
        raise HTTPException(
            status_code=429,
            detail="Too many app sign-in attempts. Please wait and try again.",
            headers={"Retry-After": str(wait_seconds)},
        )

    # Schema already pins challenge to ^[0-9a-f]{64}$ (lowercase SHA-256 hex).
    challenge_hash = str(body.challenge)
    platform = sanitize_str(body.platform or "")[:32] or None  # no NUL: PostgreSQL refuses it (was a 500)

    code = secrets.token_urlsafe(32)
    code_hash = hash_token(code)
    now = now_ms()
    ip = _client_ip(request)[:80]  # VARCHAR(80)
    ua = request.headers.get("user-agent")

    with _auth_mutation_guard(), db_conn() as conn:
        current = _auth_lock_user_conn(conn, str(user["id"]))
        now = now_ms()
        session = conn.execute(
            text("SELECT 1 FROM sessions WHERE id=:sid AND user_id=:uid AND expires_at>:now"),
            {"sid": str(user.get("session_id") or ""), "uid": user["id"], "now": now},
        ).first()
        if not current or not session:
            raise HTTPException(status_code=401, detail="Sign in again before connecting the app")
        if body.consumeSession:  # the tab only existed to sign the app in: no lock-free session left behind
            conn.execute(
                text("UPDATE sessions SET expires_at=:cap WHERE id=:sid AND user_id=:uid AND expires_at>:cap"),
                {"cap": now + 10 * 60 * 1000, "sid": str(user.get("session_id") or ""), "uid": user["id"]},
            )
        # One live code per user, plus opportunistic cleanup of dead codes —
        # same atomic single-statement pattern as password_resets.
        conn.execute(
            text(
                "DELETE FROM app_logins WHERE expires_at <= :now "
                "OR used_at IS NOT NULL OR user_id = :user_id"
            ),
            {"now": now, "user_id": user["id"]},
        )
        conn.execute(
            text(
                """
                INSERT INTO app_logins (
                  id, user_id, code_hash, challenge_hash,
                  created_at, expires_at, used_at, ip, user_agent, platform
                )
                VALUES (
                  :id, :user_id, :code_hash, :challenge_hash,
                  :created_at, :expires_at, NULL, :ip, :user_agent, :platform
                )
                """
            ),
            {
                "id": new_id("applogin"),
                "user_id": user["id"],
                "code_hash": code_hash,
                "challenge_hash": challenge_hash,
                "created_at": now,
                "expires_at": now + APP_LOGIN_CODE_TTL_MS,
                "ip": ip,
                "user_agent": ua,
                "platform": platform,
            },
        )

    audit(
        user["id"],
        "app_login_handoff",
        "auth",
        user["id"],
        f"App sign-in handoff code issued for {user['email']}",
        {"platform": platform or "unknown"},
    )
    return {"code": code, "expiresInMs": APP_LOGIN_CODE_TTL_MS}


@app.post("/api/auth/app-login/exchange", response_model=LoginResponse)
def app_login_exchange(body: AppLoginExchangeRequest, request: Request):
    """Redeem a one-time handoff code + PKCE verifier for an app session.

    Anonymous by design (the app has no session yet). Every failure is the
    same generic 400 so the endpoint discloses nothing about which part was
    wrong; the code is burned on first claim regardless of the verifier
    outcome, so an intercepted code cannot be retried against.
    """
    require_same_origin(request)

    allowed, wait_ms = _app_exchange_rate_check(request)
    if not allowed:
        wait_seconds = max(1, int(wait_ms / 1000))
        raise HTTPException(
            status_code=429,
            detail="Too many attempts. Please wait and try again.",
            headers={"Retry-After": str(wait_seconds)},
        )

    invalid = HTTPException(status_code=400, detail="Invalid or expired sign-in code")
    code = str(body.code or "").strip()
    verifier = str(body.verifier or "").strip()
    if not _valid_app_login_token(code) or not _valid_app_login_token(verifier):
        raise invalid

    code_hash = hash_token(code)
    computed_challenge = hashlib.sha256(verifier.encode("utf-8")).hexdigest()
    now = now_ms()

    with db_conn() as conn:
        row = (
            conn.execute(
                text(
                    "SELECT id, user_id, challenge_hash FROM app_logins "
                    "WHERE code_hash = :code_hash LIMIT 1"
                ),
                {"code_hash": code_hash},
            )
            .mappings()
            .first()
        )
    if not row:
        raise invalid

    # Lock the user BEFORE the code, matching password rotation. Code claim
    # and session creation must commit together: otherwise rotation can run
    # in between and the exchange can re-create access after revocation.
    with _auth_mutation_guard(), db_conn() as conn:
        user = _auth_lock_user_conn(conn, str(row.get("user_id") or ""))
        if not user:
            raise invalid
        now = now_ms()
        # Atomically claim the one-shot code BEFORE verifying the challenge:
        # exactly one exchange can ever win, and a wrong-verifier attempt
        # burns the code instead of leaving it retryable.
        claimed = conn.execute(
            text(
                "UPDATE app_logins SET used_at = :used_at "
                "WHERE id = :id AND code_hash=:code_hash AND user_id=:uid "
                "AND used_at IS NULL AND expires_at > :now"
            ),
            {"used_at": now, "now": now, "id": row["id"], "code_hash": code_hash, "uid": user["id"]},
        )
        if claimed.rowcount != 1:
            raise invalid

        valid_verifier = secrets_compare(computed_challenge, str(row.get("challenge_hash") or ""))
        if valid_verifier:
            session_id, token = _insert_session_conn(
                conn, user["id"], request, duration_ms=APP_LOGIN_SESSION_MS
            )

    # Raise after committing so a wrong verifier still burns the one-shot code.
    if not valid_verifier:
        raise invalid
    cookie_val = new_session_cookie_value(session_id, token)

    resp = JSONResponse(content=LoginResponse(user=user_row_to_public(user)).model_dump())
    # Same cookie semantics as /api/auth/login: the packaged apps either call
    # through Capacitor's native HTTP layer (no Origin header — the native
    # cookie jar ignores SameSite) or from a trusted app WebView origin, which
    # needs SameSite=None to be sent cross-site.
    login_origin = request.headers.get("origin") or ""
    is_mobile_app_login = login_origin in MOBILE_APP_ORIGINS
    resp.set_cookie(
        COOKIE_NAME,
        cookie_val,
        httponly=True,
        secure=True if is_mobile_app_login else _cookie_secure_for(request),
        samesite="none" if is_mobile_app_login else "lax",
        max_age=int(APP_LOGIN_SESSION_MS / 1000),
        path="/",
    )

    audit(
        user["id"],
        "app_login",
        "auth",
        user["id"],
        f"User {user['email']} signed in via system-browser app login",
        {"sessionLifetimeMs": APP_LOGIN_SESSION_MS},
    )
    return resp


# A single collection can never contribute more than this to one bootstrap.
# Without a ceiling the loop below follows the table however large it grows,
# so one request's memory is bounded only by the database size.
_PAGE_ALL_MAX_ROWS = 20000


def _page_all(collection: str, **kwargs: Any) -> list[dict[str, Any]]:
    # list_entities caps a single call at 1000 rows; page through so callers
    # keep a "returns all records" contract instead of silently truncating.
    out: list[dict[str, Any]] = []
    offset = 0
    while True:
        page = list_entities(collection, limit=1000, offset=offset, **kwargs)
        out.extend(page)
        if len(page) < 1000:
            return out
        if len(out) >= _PAGE_ALL_MAX_ROWS:
            print(
                f"[albayan] bootstrap truncated {collection} at {len(out)} rows; "
                "the client pages the remainder through delta sync."
            )
            return out
        offset += 1000


def _bootstrap_fetch_scoped(collection: str, user: dict[str, Any]) -> list[dict[str, Any]]:
    """Fetch a collection for /api/bootstrap using the SAME visibility rules as
    GET /api/collections/{collection}. Previously bootstrap returned the entire
    table to any authenticated user, so a Delivery driver (or a viewOwn-only
    user) received every ad/receipt/customer in the business. This mirrors
    get_collection's delivery scoping and view/viewOwn permission checks.
    """
    role_lower = str(user.get("role") or "").lower()
    # NEVER inline media in the startup payload. Receipts, ads and campaigns
    # carry base64 photos up to 8 MB each, and this route pages through the
    # WHOLE table — one login could stream hundreds of megabytes and pin the
    # container's memory. Nothing is lost: photos hydrate on demand through
    # GET /api/collections/{c}/{id} and the primary-photo route, which is what
    # the shipped client already does (LIGHTWEIGHT_MEDIA_COLLECTIONS).
    include_media = False

    # Delivery users: only records assigned to them (mirror get_collection).
    if role_lower == "delivery" and collection in {"ads", "receipts", "customers"}:
        uid = sanitize_str(str(user.get("id") or ""))[:80]
        if not uid:
            return []
        if collection in {"ads", "receipts"}:
            return _page_all(
                collection,
                include_deleted=False,
                assigned_to=uid,
                include_media=include_media,
            )
        # Use the same SQL membership scope as list/delta reads. Reloading all
        # ad/receipt bodies here duplicated startup work, and passing their IDs
        # to id_in silently lost customers after its 1,000-ID safety ceiling.
        return _page_all(
            "customers", include_deleted=False, referenced_customer_by=uid,
            include_media=include_media,
        )

    module = _module_for_collection(collection)
    action = _action_for_collection(collection, "view")
    can_view_all = user_has_permission(user, module, action)
    can_view_own = user_has_permission(user, module, action, record_creator_id=str(user.get("id") or ""))
    if not can_view_all and not can_view_own:
        return []

    include_deleted = can_view_all and user_has_permission(
        user, module, _action_for_collection(collection, "delete")
    )
    created_by_filter = None if can_view_all else str(user.get("id") or "")
    return _page_all(
        collection,
        include_deleted=include_deleted,
        created_by=created_by_filter,
        include_media=include_media,
    )


@app.get("/api/bootstrap", response_model=BootstrapResponse)
def bootstrap(user: dict[str, Any] = Depends(current_user)):
    # For huge datasets, prefer the paginated endpoints.
    # This endpoint returns all records and is best for small/medium deployments.
    from .rate_limiter import check_rate_limit
    _allowed, _left, _retry_ms = check_rate_limit(f"bootstrap:{user['id']}", max_attempts=30, window_ms=60 * 1000)
    if not _allowed:  # seconds of CPU and pool time per call; a human reloads a few times, not thirty
        raise HTTPException(status_code=429, detail="Too many full reloads; wait a moment", headers={"Retry-After": str(max(1, int((_retry_ms or 0) / 1000)))})
    ads = _bootstrap_fetch_scoped("ads", user)
    receipts = _bootstrap_fetch_scoped("receipts", user)
    customers = _bootstrap_fetch_scoped("customers", user)
    pages = _bootstrap_fetch_scoped("pages", user)
    # Exchange-rate history is non-sensitive reference data every client needs to
    # render historical money conversions; keep it readable to all authenticated
    # users (unchanged behavior). Who set each rate reaches staff only (P1-05).
    exh = _page_all("exchangeRateHistory", include_deleted=True)
    logs = []  # audit logs are available via /api/audit

    return BootstrapResponse(
        user=user_row_to_public(user),
        ads=[_project_entity_contacts_for_user(e, user)["data"] for e in ads],
        receipts=[_project_entity_contacts_for_user(e, user)["data"] for e in receipts],
        customers=[_project_entity_contacts_for_user(e, user)["data"] for e in customers],
        pages=[e["data"] for e in pages],
        exchangeRateHistory=[_project_entity_contacts_for_user(e, user)["data"] for e in exh],
        logs=logs,
    )


# Names that are permission MODULES (or UI views) but are NOT real generic-store
# collections. The generic /api/collections routes must refuse them so a caller
# holding the matching module grant cannot create/read/patch/delete isolated
# shadow entities (e.g. a junk type="users" row that never reaches the real auth
# users table). Real accounts, deliveries, audit logs and settings each have
# their own dedicated, properly-gated endpoints.
_NON_STORE_COLLECTIONS = frozenset({"users", "deliveries", "settings", "analytics", "auditLogs", "metaHealthState", "officeAlerts", "officeAlertState"}) | (
    SOCIAL_STUDIO_COLLECTIONS  # router-only: /api/social-studio validates ownership + Meta ids
)


def _reject_non_store_collection(name: str) -> None:
    if name in _NON_STORE_COLLECTIONS or re.fullmatch(r"meta[A-Za-z]*State", name):  # + Meta sync state, as import/restore
        raise HTTPException(status_code=404, detail="Unknown collection")


def _module_for_collection(name: str) -> str:
    # collection names map to permission modules
    if name in {"ads", "receipts", "customers", "pages"}:
        return name
    if name == "exchangeRateHistory":
        return "settings"
    return name


def _action_for_collection(collection: str, op: str) -> str:
    """
    Map collection operations to permission actions.
    op: view | add | edit | delete
    """
    if collection == "exchangeRateHistory":
        # This is controlled by Settings permissions in the frontend
        if op in {"add", "edit", "delete"}:
            return "manageExchangeRate"
        return "view"
    return op


# Per-user money records. There is NO grantable permission module for these
# (they never appear in the frontend's PERMISSION_MODULES), so a module-based
# check would 403 every non-admin forever — even one holding all permissions.
# Instead, non-admins get ownership-scoped access to their own rows.
PERSONAL_SCOPED_COLLECTIONS = {"walletTransactions", "serviceSubscriptions", "walletPaymentRequests"}

WALLET_CURRENCIES = frozenset({"LYD", "USD", "EUR"})
MAX_WALLET_AMOUNT_MINOR = 1_000_000_000_000

# Server-owned subscription catalog.  Client-supplied price, currency, expiry,
# and duration are deliberately ignored.  Current UI offers are free; changing
# a service to paid must happen here (or in a future catalog table), never in a
# browser bundle.
SERVICE_SUBSCRIPTION_CATALOG: dict[str, dict[str, Any]] = {
    "international_shipping": {"priceMinor": 0, "currency": "LYD", "durationDays": 30},
    "local_shipping": {"priceMinor": 0, "currency": "LYD", "durationDays": 30},
    "warehouse": {"priceMinor": 0, "currency": "LYD", "durationDays": 30},
    "smart_systems": {"priceMinor": 0, "currency": "LYD", "durationDays": 30},
    "clothes_system": {"priceMinor": 0, "currency": "LYD", "durationDays": 30},
    "ad_maker": {"priceMinor": 0, "currency": "LYD", "durationDays": 30},
}


def _iso_utc(dt: datetime | None = None) -> str:
    return (dt or datetime.now(timezone.utc)).astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _entity_from_db_row(row: Any) -> dict[str, Any]:
    d = dict(row)
    return {
        "id": str(d["id"]),
        "type": str(d["type"]),
        "deleted": bool(d["deleted"]),
        "createdAt": int(d["created_at"]),
        "createdBy": d.get("created_by"),
        "lastModified": int(d["last_modified"]),
        "data": json_loads(d.get("data_json") or "{}") or {},
    }


def _insert_entity_in_transaction(
    conn: Any,
    collection: str,
    entity_id: str | None,
    data: dict[str, Any],
    created_by: str,
) -> dict[str, Any]:
    """Insert one entity using an already-open transaction."""
    collection = sanitize_str(str(collection or ""))[:40]
    entity_id = validate_entity_id(entity_id or new_id(collection[:10] or "id"))
    if not collection or not entity_id:
        raise HTTPException(status_code=400, detail="Invalid entity id/type")
    existing = conn.execute(
        text("SELECT id FROM entities WHERE type = :type AND id = :id LIMIT 1"),
        {"type": collection, "id": entity_id},
    ).first()
    if existing:
        raise HTTPException(status_code=409, detail="ID already exists")

    now = now_ms()
    clean = sanitize_json(data or {}) or {}
    clean["id"] = entity_id
    clean["_created"] = now
    clean["_lastModified"] = now
    clean["_deleted"] = False
    clean["createdBy"] = created_by
    # Same denormalized creator-name stamp as upsert_entity: keeps "Created
    # by" readable after the creator's account is soft-deleted.
    if created_by:
        _creator_row = conn.execute(
            text("SELECT name FROM users WHERE id = :id LIMIT 1"),
            {"id": str(created_by)},
        ).mappings().first()
        if _creator_row and _creator_row.get("name"):
            clean["createdByName"] = sanitize_str(str(_creator_row["name"]))[:120]
    # Same authoritative customer-name stamp as upsert_entity's create branch.
    # This covers the atomic ad create and the receipt-transfer target receipt,
    # which insert through this helper rather than upsert_entity. Only the NAME
    # is copied — phone/contact stay gated by the contact projection.
    if collection in CUSTOMER_NAME_STAMP_TYPES:
        _cust_name = _lookup_customer_display_name(conn, clean.get("customerId"))
        if _cust_name:
            clean["customerName"] = _cust_name
        elif clean.get("customerName") is not None and not isinstance(clean.get("customerName"), str):
            clean.pop("customerName", None)
    assert_financial_period_open(collection, clean, conn=conn)
    conn.execute(
        text(
            """
            INSERT INTO entities (type, id, data_json, deleted, created_at, created_by, last_modified)
            VALUES (:type, :id, :data_json, false, :created_at, :created_by, :last_modified)
            """
        ),
        {
            "type": collection,
            "id": entity_id,
            "data_json": json_dumps(clean),
            "created_at": now,
            "created_by": created_by,
            "last_modified": now,
        },
    )
    return {
        "id": entity_id,
        "type": collection,
        "deleted": False,
        "createdAt": now,
        "createdBy": created_by,
        "lastModified": now,
        "data": clean,
    }


def _find_entity_by_idempotency(conn: Any, collection: str, key: str) -> dict[str, Any] | None:
    # A blank key matches nothing. Without this it would match the first row
    # that has NO idempotencyKey at all (both this query and the old Python
    # scan compare against ""), and a caller would read that unrelated row as
    # "this payment already happened" and skip a real one. Wallet callers can
    # never get here blank (_validate_wallet_values demands 8+ characters);
    # this makes the guarantee independent of the caller.
    if not str(key or "").strip():
        return None
    # Filter in SQL. This runs on the money paths while FOR UPDATE locks are
    # held, and the old form loaded EVERY row of the collection (photos and
    # all) to compare one string. The Python scan stays as a fallback so a
    # dialect without JSON support still behaves identically.
    try:
        key_expr = json_field_sql("idempotencyKey")
        rows = conn.execute(
            text(
                "SELECT * FROM entities WHERE type = :type AND deleted = false "
                f"AND {key_expr} = :key"
            ),
            {"type": collection, "key": key},
        ).mappings().all()
        return _entity_from_db_row(rows[0]) if rows else None
    except Exception:
        rows = conn.execute(
            text("SELECT * FROM entities WHERE type = :type AND deleted = false"),
            {"type": collection},
        ).mappings().all()
        for row in rows:
            data = json_loads(row.get("data_json") or "{}") or {}
            if str(data.get("idempotencyKey") or "") == key:
                return _entity_from_db_row(row)
        return None


def _wallet_amount_minor(data: dict[str, Any]) -> int:
    try:
        amount = int(data.get("amountMinor"))
    except (TypeError, ValueError, OverflowError):
        try:
            amount = round(float(data.get("amount")) * 100)
        except (TypeError, ValueError, OverflowError):
            return 0
    return amount if amount > 0 else 0


def _wallet_balance_minor(conn: Any, user_id: str, currency: str) -> int:
    # Only this user's rows in this currency are needed, so let the database
    # do the filtering. Every wallet debit calls this while holding FOR UPDATE
    # locks, and reading the WHOLE ledger there means each transfer parses
    # every transaction ever made while other writers queue behind the lock.
    # The comparisons below mirror the Python fallback exactly, including
    # comparing the stored currency uppercased against `currency` as given.
    try:
        rows = conn.execute(
            text(
                "SELECT data_json FROM entities "
                "WHERE type = 'walletTransactions' AND deleted = false "
                f"AND UPPER(COALESCE({json_field_sql('currency')}, '')) = :cur "
                f"AND ({json_field_sql('toUserId')} = :uid "
                f"OR {json_field_sql('fromUserId')} = :uid)"
            ),
            {"cur": currency, "uid": user_id},
        ).mappings().all()
    except Exception:
        rows = conn.execute(
            text("SELECT data_json FROM entities WHERE type = 'walletTransactions' AND deleted = false")
        ).mappings().all()
    balance = 0
    for row in rows:
        data = json_loads(row.get("data_json") or "{}") or {}
        if str(data.get("currency") or "").upper() != currency:
            continue
        amount = _wallet_amount_minor(data)
        if str(data.get("toUserId") or "") == user_id:
            balance += amount
        if str(data.get("fromUserId") or "") == user_id:
            balance -= amount
    return balance


def _wallet_available_after_holds(conn: Any, user_id: str, currency: str) -> int:
    """Ledger balance minus budgets promised to Submitted campaigns (USD).

    Every wallet DEBIT must use this number, or money already promised to a
    submitted campaign could leave through a transfer or subscription and
    make the later approval capture fail. Holds are read BEFORE the balance (two READ COMMITTED
    reads): no hold can grow while the caller holds the owner's row, so a sibling approval committing
    between them (capture, then Approved) only lowers this; balance first could see neither (over-reserve)."""
    holds = wallet_campaign_holds_minor(conn, user_id) if str(currency or "").upper() == "USD" else 0
    return _wallet_balance_minor(conn, user_id, currency) - holds


def _lock_and_validate_wallet_users(conn: Any, user_ids: list[str], *, postgres: bool) -> None:
    """Validate active wallet participants and lock them in stable order."""
    for uid in sorted({sanitize_str(str(x or ""))[:80] for x in user_ids if x and x != "system"}):
        suffix = " FOR UPDATE" if postgres else ""
        row = conn.execute(
            text(f"SELECT id FROM users WHERE id = :id AND deleted = false{suffix}"),
            {"id": uid},
        ).first()
        if not row:
            raise HTTPException(status_code=404, detail=f"Wallet user not found: {uid}")


def _lock_idempotency_key(conn: Any, key: str, *, postgres: bool, namespace: str = "wallet") -> None:
    """Serialize equal idempotency keys, including across different users."""
    if not postgres:
        # Every SQLite money operation already holds _SQLITE_WALLET_LOCK.
        return
    conn.execute(
        text(
            "SELECT pg_advisory_xact_lock("
            "hashtextextended(CAST(:key AS text), 0)"
            ")"
        ),
        {"key": f"{namespace}:{key}"},
    )


# Key prefixes the SERVER mints for money it controls. A caller must never be
# able to occupy one of these; see _validate_wallet_values below.
_RESERVED_IDEMPOTENCY_PREFIXES = frozenset(
    {"cpay:", "rel:", "stoprefund:", "rev:", "payreq:", "subpay:"}
)


def _validate_wallet_values(amount_minor: Any, currency: Any, idempotency_key: Any) -> tuple[int, str, str]:
    if isinstance(amount_minor, bool):
        raise HTTPException(status_code=400, detail="amountMinor must be an integer")
    if isinstance(amount_minor, float) and not amount_minor.is_integer():
        raise HTTPException(status_code=400, detail="amountMinor must be an integer")
    try:
        amount = int(amount_minor)
    except (TypeError, ValueError, OverflowError):
        raise HTTPException(status_code=400, detail="amountMinor must be an integer")
    if amount <= 0 or amount > MAX_WALLET_AMOUNT_MINOR:
        raise HTTPException(status_code=400, detail="Invalid amountMinor")
    cur = sanitize_str(str(currency or "")).upper()[:3]
    if cur not in WALLET_CURRENCIES:
        raise HTTPException(status_code=400, detail="Unsupported wallet currency")
    idem = sanitize_str(str(idempotency_key or ""), 120)
    if len(idem) < 8:
        raise HTTPException(status_code=400, detail="idempotencyKey is required (minimum 8 characters)")
    # The server derives its OWN keys for money it controls: cpay: (campaign
    # capture), rel: (crashed-approval release), stoprefund: (stop refund),
    # rev: (admin reversal), payreq: (confirmed charge), subpay: (subscription
    # payment). Those keys are predictable from data the customer can see, so
    # a caller allowed to pick one could pre-create a 1-cent row that the
    # server later mistakes for its own committed payment — and get an
    # approved campaign, or a second refund, for free. Legitimate clients send
    # generated ids, so nothing real uses these prefixes.
    if idem.split(":", 1)[0] + ":" in _RESERVED_IDEMPOTENCY_PREFIXES:
        raise HTTPException(status_code=400, detail="idempotencyKey uses a reserved prefix")
    return amount, cur, idem


def _wallet_transfer_atomic(
    actor: dict[str, Any],
    *,
    to_user_id: str,
    amount_minor: Any,
    currency: Any,
    idempotency_key: Any,
    memo: Any = None,
    requested_id: str | None = None,
) -> tuple[dict[str, Any], bool]:
    from_uid = sanitize_str(str(actor.get("id") or ""))[:80]
    to_uid = sanitize_str(str(to_user_id or ""))[:80]
    amount, cur, idem = _validate_wallet_values(amount_minor, currency, idempotency_key)
    if not from_uid or not to_uid:
        raise HTTPException(status_code=400, detail="Missing wallet participant")
    if to_uid == "system":
        raise HTTPException(status_code=403, detail="Transfers to the system account require a server operation")
    if from_uid == to_uid:
        raise HTTPException(status_code=400, detail="Cannot transfer to self")

    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_WALLET_LOCK
    with guard:
        with db_conn() as conn:
            _lock_and_validate_wallet_users(conn, [from_uid, to_uid], postgres=postgres)
            _lock_idempotency_key(conn, idem, postgres=postgres)
            prior = _find_entity_by_idempotency(conn, "walletTransactions", idem)
            if prior:
                d = prior.get("data") or {}
                same = (
                    str(d.get("type") or "") == "transfer"
                    and str(d.get("fromUserId") or "") == from_uid
                    and str(d.get("toUserId") or "") == to_uid
                    and str(d.get("currency") or "") == cur
                    and _wallet_amount_minor(d) == amount
                )
                if not same:
                    raise HTTPException(status_code=409, detail="Idempotency key was already used for another operation")
                return prior, False
            if _wallet_available_after_holds(conn, from_uid, cur) < amount:
                raise HTTPException(status_code=409, detail="Insufficient wallet balance")
            data = {
                "type": "transfer",
                "schemaVersion": 2,
                "amountMinor": amount,
                "amount": amount / 100,
                "currency": cur,
                "fromUserId": from_uid,
                "toUserId": to_uid,
                "memo": sanitize_str(str(memo or "Transfer"))[:180],
                "idempotencyKey": idem,
                "status": "posted",
                "createdAt": _iso_utc(),
            }
            return _insert_entity_in_transaction(
                conn, "walletTransactions", requested_id, data, from_uid
            ), True


def _wallet_top_up_atomic(
    admin: dict[str, Any],
    *,
    user_id: str,
    amount_minor: Any,
    currency: Any,
    idempotency_key: Any,
    memo: Any = None,
    requested_id: str | None = None,
) -> tuple[dict[str, Any], bool]:
    if str(admin.get("role") or "").lower() != "admin":
        raise HTTPException(status_code=403, detail="Admin only")
    uid = sanitize_str(str(user_id or ""))[:80]
    amount, cur, idem = _validate_wallet_values(amount_minor, currency, idempotency_key)
    if not uid or uid == "system":
        raise HTTPException(status_code=400, detail="Invalid top-up recipient")

    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_WALLET_LOCK
    with guard:
        with db_conn() as conn:
            _lock_and_validate_wallet_users(conn, [uid], postgres=postgres)
            _lock_idempotency_key(conn, idem, postgres=postgres)
            prior = _find_entity_by_idempotency(conn, "walletTransactions", idem)
            if prior:
                d = prior.get("data") or {}
                same = (
                    str(d.get("type") or "") == "credit"
                    and not d.get("fromUserId")
                    and str(d.get("toUserId") or "") == uid
                    and str(d.get("currency") or "") == cur
                    and _wallet_amount_minor(d) == amount
                )
                if not same:
                    raise HTTPException(status_code=409, detail="Idempotency key was already used for another operation")
                return prior, False
            data = {
                "type": "credit",
                "schemaVersion": 2,
                "amountMinor": amount,
                "amount": amount / 100,
                "currency": cur,
                "fromUserId": None,
                "toUserId": uid,
                "memo": sanitize_str(str(memo or "Top-up"))[:180],
                "idempotencyKey": idem,
                "status": "posted",
                "createdAt": _iso_utc(),
            }
            return _insert_entity_in_transaction(
                conn, "walletTransactions", requested_id, data, str(admin.get("id") or "system")
            ), True


def _wallet_reversal_atomic(
    admin: dict[str, Any], transaction_id: str, memo: Any = None
) -> tuple[dict[str, Any], bool]:
    if str(admin.get("role") or "").lower() != "admin":
        raise HTTPException(status_code=403, detail="Admin only")
    tx_id = sanitize_str(str(transaction_id or ""))[:80]
    if not tx_id:
        raise HTTPException(status_code=400, detail="Missing transactionId")
    idem = f"rev:{tx_id}"
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_WALLET_LOCK
    with guard:
        with db_conn() as conn:
            row = conn.execute(
                text(
                    "SELECT * FROM entities WHERE type = 'walletTransactions' "
                    "AND id = :id AND deleted = false LIMIT 1"
                ),
                {"id": tx_id},
            ).mappings().first()
            if not row:
                raise HTTPException(status_code=404, detail="Wallet transaction not found")
            original = _entity_from_db_row(row)
            od = original.get("data") or {}
            if str(od.get("type") or "") == "reversal":
                raise HTTPException(status_code=400, detail="A reversal cannot itself be reversed")
            if str(od.get("type") or "") in {"campaign_payment", "campaign_refund", "campaign_payment_release"}:
                # A raw reversal would be a second payout beside stop's door.
                raise HTTPException(
                    status_code=409,
                    detail="Campaign budget rows cannot be reversed — stop the campaign to refund it",
                )
            from_uid = sanitize_str(str(od.get("toUserId") or "system"))[:80] or "system"
            to_uid = sanitize_str(str(od.get("fromUserId") or "system"))[:80] or "system"
            _lock_and_validate_wallet_users(conn, [from_uid, to_uid], postgres=postgres)
            _lock_idempotency_key(conn, idem, postgres=postgres)
            prior = _find_entity_by_idempotency(conn, "walletTransactions", idem)
            if prior:
                return prior, False
            amount = _wallet_amount_minor(od)
            cur = sanitize_str(str(od.get("currency") or "")).upper()[:3]
            if amount <= 0 or cur not in WALLET_CURRENCIES:
                raise HTTPException(status_code=400, detail="Original wallet transaction is invalid")
            data = {
                "type": "reversal",
                "schemaVersion": 2,
                "amountMinor": amount,
                "amount": amount / 100,
                "currency": cur,
                "fromUserId": from_uid,
                "toUserId": to_uid,
                "memo": sanitize_str(str(memo or f"Reversal of {tx_id}"))[:180],
                "idempotencyKey": idem,
                "status": "posted",
                "referenceType": "reversalOf",
                "referenceId": tx_id,
                "createdAt": _iso_utc(),
            }
            return _insert_entity_in_transaction(
                conn, "walletTransactions", None, data, str(admin.get("id") or "system")
            ), True


def _parse_subscription_expiry(value: Any) -> datetime | None:
    raw = str(value or "").strip()
    if not raw:
        return None
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        return parsed.replace(tzinfo=parsed.tzinfo or timezone.utc).astimezone(timezone.utc)
    except (TypeError, ValueError):
        return None


def _subscription_purchase_atomic(
    actor: dict[str, Any],
    *,
    service_id: str,
    idempotency_key: str,
    user_id: str | None = None,
    requested_id: str | None = None,
) -> tuple[dict[str, Any], bool, dict[str, Any] | None]:
    """Legacy single-service purchase = the implicit ``svc:{id}`` plan.

    Same request/response shape as always; repurchasing now EXTENDS from the
    current expiry (renewal) instead of failing with 'already active'.
    """
    sid = sanitize_str(str(service_id or ""))[:80]
    if sid not in SERVICE_SUBSCRIPTION_CATALOG:
        raise HTTPException(status_code=400, detail="Service is not available for subscription")
    rows, created, payment = plan_purchase_atomic(
        actor,
        _WALLET_PAYMENTS_CTX,
        plan_id=f"svc:{sid}",
        idempotency_key=idempotency_key,
        user_id=user_id,
        requested_id=requested_id,
    )
    return rows[0], created, payment


def _subscription_cancel_atomic(
    actor: dict[str, Any], entity_id: str, expected_last_modified: int | None
) -> dict[str, Any]:
    """Apply exactly one active -> canceled transition under a DB/user lock."""
    sub_id = validate_entity_id(entity_id)
    initial = get_entity("serviceSubscriptions", sub_id)
    if not initial:
        raise HTTPException(status_code=404, detail="Not found")
    initial_data = initial.get("data") or {}
    target_uid = sanitize_str(str(initial_data.get("userId") or ""))[:80]
    actor_uid = sanitize_str(str(actor.get("id") or ""))[:80]
    if not target_uid or not actor_uid:
        raise HTTPException(status_code=400, detail="Subscription has an invalid user")
    if str(actor.get("role") or "").lower() != "admin" and target_uid != actor_uid:
        raise HTTPException(status_code=403, detail="Forbidden")

    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_WALLET_LOCK
    with guard:
        with db_conn() as conn:
            _lock_and_validate_wallet_users(conn, [target_uid], postgres=postgres)
            suffix = " FOR UPDATE" if postgres else ""
            row = conn.execute(
                text(
                    "SELECT * FROM entities WHERE type='serviceSubscriptions' "
                    f"AND id=:id AND deleted=false LIMIT 1{suffix}"
                ),
                {"id": sub_id},
            ).mappings().first()
            if not row:
                raise HTTPException(status_code=404, detail="Not found")
            current = _entity_from_db_row(row)
            data = current.get("data") or {}
            if str(actor.get("role") or "").lower() != "admin" and str(data.get("userId") or "") != actor_uid:
                raise HTTPException(status_code=403, detail="Forbidden")
            if expected_last_modified is not None and int(current["lastModified"]) != int(expected_last_modified):
                raise HTTPException(status_code=409, detail="Conflict: record has changed")
            if str(data.get("status") or "").lower() != "active":
                raise HTTPException(status_code=409, detail="Only an active subscription can be canceled")

            canceled_at = _iso_utc()
            baseline = int(current["lastModified"])
            modified = max(now_ms(), baseline + 1)
            data.update(
                {
                    "status": "canceled",
                    "canceledAt": canceled_at,
                    "expiresAt": canceled_at,
                    "canceledBy": actor_uid,
                    "_lastModified": modified,
                }
            )
            result = conn.execute(
                text(
                    "UPDATE entities SET data_json=:data, last_modified=:modified "
                    "WHERE type='serviceSubscriptions' AND id=:id AND deleted=false "
                    "AND last_modified=:baseline"
                ),
                {"data": json_dumps(data), "modified": modified, "id": sub_id, "baseline": baseline},
            )
            if int(result.rowcount or 0) != 1:
                raise HTTPException(status_code=409, detail="Conflict: record has changed")
            return {
                **current,
                "lastModified": modified,
                "data": data,
            }


CLOTHES_ORDER_STATUSES = frozenset({"New", "On the way", "Delivered", "Returned", "Canceled"})
CLOTHES_ORDER_ACTIVE_STATUSES = frozenset({"New", "On the way", "Delivered"})
CLOTHES_PAYMENT_STATUSES = frozenset({"Not Paid", "Partially Paid", "Paid"})
CLOTHES_ORDER_MUTATION_COLLECTION = "clothesOrderMutations"
CLOTHES_SHIPMENT_STATUSES = frozenset({"Ordered", "Shipped", "Arrived", "Received"})
CLOTHES_SHIPMENT_MUTATION_COLLECTION = "clothesShipmentMutations"
CLOTHES_ORDER_SERVER_CONTROLLED_COLLECTIONS = frozenset(
    {
        "clothesOrders",
        CLOTHES_ORDER_MUTATION_COLLECTION,
        CLOTHES_SHIPMENT_MUTATION_COLLECTION,
    }
)
CLOTHES_INVENTORY_RESTORE_BLOCKED_COLLECTIONS = frozenset(
    {*CLOTHES_ORDER_SERVER_CONTROLLED_COLLECTIONS, "clothesProducts", "clothesShipments"}
)
GENERIC_RESTORE_BLOCKED_COLLECTIONS = frozenset(
    {*CLOTHES_INVENTORY_RESTORE_BLOCKED_COLLECTIONS, "ads", "receipts", "dollarPurchases", FINANCIAL_CLOSE_COLLECTION}
)
CLOTHES_BUSINESS_COLLECTIONS = frozenset(
    {"clothesProducts", "clothesShipments", "clothesOrders", "clothesSettings"}
)
_CLOTHES_ORDER_EDITABLE_FIELDS = frozenset(
    {
        "customerName",
        "customerPhone",
        "note",
        "lines",
        "deliveryFeeLYD",
        "paymentStatus",
        "amountPaidLYD",
        "paymentMethod",
    }
)


def _has_active_clothes_subscription(user: dict[str, Any]) -> bool:
    if str(user.get("role") or "").lower() == "admin":
        return True
    uid = sanitize_str(str(user.get("id") or ""))[:80]
    if not uid:
        return False
    dialect = str(get_engine().dialect.name or "")
    with db_conn() as conn:
        try:
            if dialect == "postgresql":
                sql = (
                    "SELECT data_json FROM entities WHERE type='serviceSubscriptions' "
                    "AND deleted=false AND (data_json::jsonb ->> 'userId')=:uid "
                    "AND (data_json::jsonb ->> 'serviceId')='clothes_system' "
                    "AND lower(data_json::jsonb ->> 'status')='active'"
                )
            else:
                sql = (
                    "SELECT data_json FROM entities WHERE type='serviceSubscriptions' "
                    "AND deleted=false AND json_extract(data_json, '$.userId')=:uid "
                    "AND json_extract(data_json, '$.serviceId')='clothes_system' "
                    "AND lower(json_extract(data_json, '$.status'))='active'"
                )
            rows = conn.execute(text(sql), {"uid": uid}).mappings().all()
        except Exception:
            rows = conn.execute(
                text(
                    "SELECT data_json FROM entities "
                    "WHERE type='serviceSubscriptions' AND deleted=false"
                )
            ).mappings().all()
    now_dt = datetime.now(timezone.utc)
    for row in rows:
        data = json_loads(row.get("data_json") or "{}") or {}
        if (
            str(data.get("userId") or "") != uid
            or str(data.get("serviceId") or "") != "clothes_system"
            or str(data.get("status") or "").lower() != "active"
        ):
            continue
        expiry = _parse_subscription_expiry(data.get("expiresAt"))
        if expiry is None or expiry > now_dt:
            return True
    return False


def _require_clothes_subscription(user: dict[str, Any]) -> None:
    if not _has_active_clothes_subscription(user):
        raise HTTPException(status_code=403, detail="An active clothes_system subscription is required")


AD_CAMPAIGN_COLLECTION = "adCampaignRequests"
AD_CAMPAIGN_SERVICE_ID = "ad_maker"
AD_CAMPAIGN_OPEN_STATUSES = frozenset({"Draft", "Submitted", "Changes Requested"})
AD_CAMPAIGN_DELETABLE_STATUSES = frozenset(
    {"Draft", "Changes Requested", "Approved", "Rejected", "Stopped"}
)
MAX_AD_CAMPAIGN_ACTIVE_REQUESTS_PER_OWNER = 50
# Customer content stays below this boundary, leaving ample headroom for
# server-owned workflow/audit history so submit/review can never be bricked by
# a few new timestamps or notes.
MAX_AD_CAMPAIGN_OWNER_STORAGE_BYTES = 48 * 1024 * 1024
# Full image decoding is intentionally bounded per API process. A customer can
# upload from several phone tabs, but cannot make every worker allocate a large
# pixel buffer at the same time.
_AD_CAMPAIGN_MEDIA_VALIDATION_SLOTS = threading.BoundedSemaphore(2)
AD_CAMPAIGN_WORKFLOW_FIELDS = frozenset(
    {
        "status",
        "submittedAt",
        "submittedBy",
        "reviewedAt",
        "reviewedBy",
        "reviewNote",
        "reviewDecision",
        "reviewHistory",
        "lastSubmitOperationId",
        "lastReviewOperationId",
        "approvedAt",
        "approvedBy",
        "rejectedAt",
        "rejectedBy",
        "publishedAt",
        "publishedBy",
        "publishStatus",
        "metaCampaignId",
        "metaAdSetId",
        "metaAdId",
        "failureReason",
        "spendMinorUSD",
        "paidMinorUSD",
        "paymentTransactionId",
        "paidAt",
        "stoppedAt", "stoppedBy", "stopReason", "refundMinorUSD", "closeReason",
        "refundTransactionId", "lastStopOperationId", "lastPublishOperationId",
        "createdBy",
        "creatorId",
        "createdAt",
        "_created",
        "_lastModified",
        "_deleted",
        "id",
    }
)
AD_CAMPAIGN_ALLOWED_FIELDS = frozenset(
    {
        "name",
        "objective",
        "platforms",
        "pageName",
        "connectedAssetId",
        "primaryText",
        "headline",
        "description",
        "callToAction",
        "destination",
        "locations",
        "ageMin",
        "ageMax",
        "genders",
        "languages",
        "interests",
        "startDate",
        "endDate",
        "budgetMinorUSD",
        "budgetType", "durationDays",  # durationDays: P1-11 (days the ad runs; ad_campaign_fields.py)
        "notes",
        "creativeImages",
        "creativeAssetIds",
        "specialAdCategories",
        "boostType", "sourcePostRef", "autoReply", "extendsCampaignId", "goalDetail", "locationKeys", "sourcePostId", "sourcePostPlatform",
    }
)


def _has_active_ad_maker_subscription(user: dict[str, Any]) -> bool:
    """Return whether this actor may use the customer Ads Studio service.

    Staff reviewers operate the review queue on Albayan's behalf; they are not
    customers buying the service and must not need a customer subscription.
    """
    if (
        str(user.get("role") or "").lower() == "admin"
        or user_has_permission(user, AD_CAMPAIGN_COLLECTION, "review")
    ):
        return True
    uid = sanitize_str(str(user.get("id") or ""))[:80]
    if not uid:
        return False
    dialect = str(get_engine().dialect.name or "")
    with db_conn() as conn:
        try:
            if dialect == "postgresql":
                sql = (
                    "SELECT data_json FROM entities WHERE type='serviceSubscriptions' "
                    "AND deleted=false AND (data_json::jsonb ->> 'userId')=:uid "
                    "AND (data_json::jsonb ->> 'serviceId')=:service_id "
                    "AND lower(data_json::jsonb ->> 'status')='active'"
                )
            else:
                sql = (
                    "SELECT data_json FROM entities WHERE type='serviceSubscriptions' "
                    "AND deleted=false AND json_extract(data_json, '$.userId')=:uid "
                    "AND json_extract(data_json, '$.serviceId')=:service_id "
                    "AND lower(json_extract(data_json, '$.status'))='active'"
                )
            rows = conn.execute(
                text(sql), {"uid": uid, "service_id": AD_CAMPAIGN_SERVICE_ID}
            ).mappings().all()
        except Exception:
            # Older SQLite builds may lack JSON functions. Authorization stays
            # correct by scanning the subscription ledger as a fallback.
            rows = conn.execute(
                text(
                    "SELECT data_json FROM entities "
                    "WHERE type='serviceSubscriptions' AND deleted=false"
                )
            ).mappings().all()
    now_dt = datetime.now(timezone.utc)
    for row in rows:
        data = json_loads(row.get("data_json") or "{}") or {}
        if (
            str(data.get("userId") or "") != uid
            or str(data.get("serviceId") or "") != AD_CAMPAIGN_SERVICE_ID
            or str(data.get("status") or "").lower() != "active"
        ):
            continue
        expiry = _parse_subscription_expiry(data.get("expiresAt"))
        if expiry is None or expiry > now_dt:
            return True
    return False


def _require_ad_maker_subscription(user: dict[str, Any]) -> None:
    if not _has_active_ad_maker_subscription(user):
        raise HTTPException(
            status_code=403,
            detail=f"An active {AD_CAMPAIGN_SERVICE_ID} subscription is required",
        )


def _enforce_ad_campaign_mutation_rate(user: dict[str, Any]) -> None:
    """Bound campaign mutations per account to protect storage and reviewers."""
    from .rate_limiter import check_rate_limit

    actor_id = sanitize_str(str(user.get("id") or ""))[:80]
    if not actor_id:
        raise HTTPException(status_code=401, detail="Authentication required")
    allowed, _left, retry_after_ms = check_rate_limit(
        f"ad-studio:mutations:{actor_id}", max_attempts=60, window_ms=60_000
    )
    if not allowed:
        wait_seconds = max(1, math.ceil(int(retry_after_ms or 0) / 1000))
        raise HTTPException(
            status_code=429,
            detail="Too many Ads Studio changes. Please wait and try again.",
            headers={"Retry-After": str(wait_seconds)},
        )


@contextmanager
def _ad_campaign_media_validation_slot(user: dict[str, Any]):
    """Rate-limit and cap expensive creative verification before decoding."""
    from .rate_limiter import check_rate_limit

    actor_id = sanitize_str(str(user.get("id") or ""))[:80]
    if not actor_id:
        raise HTTPException(status_code=401, detail="Authentication required")
    allowed, _left, retry_after_ms = check_rate_limit(
        f"ad-studio:media:{actor_id}", max_attempts=24, window_ms=60_000
    )
    if not allowed:
        wait_seconds = max(1, math.ceil(int(retry_after_ms or 0) / 1000))
        raise HTTPException(
            status_code=429,
            detail="Too many campaign image checks. Please wait and try again.",
            headers={"Retry-After": str(wait_seconds)},
        )
    if not _AD_CAMPAIGN_MEDIA_VALIDATION_SLOTS.acquire(blocking=False):
        raise HTTPException(
            status_code=503,
            detail="Campaign images are being checked. Please try again in a moment.",
            headers={"Retry-After": "2"},
        )
    try:
        yield
    finally:
        _AD_CAMPAIGN_MEDIA_VALIDATION_SLOTS.release()


def _ad_campaign_lock_owner_conn(conn: Any, owner_id: str, *, postgres: bool) -> None:
    owner_id = sanitize_str(str(owner_id or ""))[:80]
    if not owner_id:
        raise HTTPException(status_code=409, detail="Campaign owner is missing")
    if postgres:
        # Serializes quota checks across app processes for this owner while the
        # surrounding transaction creates or updates the campaign.
        conn.execute(
            text("SELECT pg_advisory_xact_lock(hashtext(:lock_key))"),
            {"lock_key": f"ad-studio-owner:{owner_id}"},
        )


def _enforce_ad_campaign_owner_quota_conn(
    conn: Any,
    owner_id: str,
    proposed_data: dict[str, Any],
    *,
    excluding_id: str | None,
    creating: bool,
) -> None:
    """Enforce active-record and stored-JSON quotas inside the write transaction."""
    owner_id = sanitize_str(str(owner_id or ""))[:80]
    params: dict[str, Any] = {
        "type": AD_CAMPAIGN_COLLECTION,
        "owner_id": owner_id,
    }
    where = "type=:type AND deleted=false AND created_by=:owner_id"
    if excluding_id:
        where += " AND id<>:excluding_id"
        params["excluding_id"] = validate_entity_id(excluding_id)
    dialect = str(get_engine().dialect.name or "")
    size_expr = "octet_length(data_json)" if dialect == "postgresql" else "length(data_json)"
    status_expr = (
        "COALESCE(data_json::jsonb ->> 'status', 'Draft')"
        if dialect == "postgresql"
        else "COALESCE(json_extract(data_json, '$.status'), 'Draft')"
    )
    usage = conn.execute(
        text(
            f"SELECT COALESCE(SUM(CASE WHEN {status_expr} IN "
            "('Draft','Submitted','Changes Requested') THEN 1 ELSE 0 END),0) AS active_count, "
            f"COALESCE(SUM({size_expr}), 0) AS stored_bytes "
            f"FROM entities WHERE {where}"
        ),
        params,
    ).mappings().first()
    active_count = int((usage or {}).get("active_count") or 0)
    stored_bytes = int((usage or {}).get("stored_bytes") or 0)
    if creating and active_count >= MAX_AD_CAMPAIGN_ACTIVE_REQUESTS_PER_OWNER:
        raise HTTPException(
            status_code=409,
            detail=(
                f"Ads Studio allows at most {MAX_AD_CAMPAIGN_ACTIVE_REQUESTS_PER_OWNER} "
                "open campaign requests per customer. Finish or delete an old request first."
            ),
        )
    proposed_bytes = len(json_dumps(proposed_data).encode("utf-8"))
    if stored_bytes + proposed_bytes > MAX_AD_CAMPAIGN_OWNER_STORAGE_BYTES:
        raise HTTPException(
            status_code=413,
            detail="Ads Studio storage quota reached. Remove images, or archive a finished campaign (ask us to close a running one first).",
        )


def _create_ad_campaign_atomic(
    entity_id: str,
    data: dict[str, Any],
    user: dict[str, Any],
) -> dict[str, Any]:
    """Create one customer draft with a race-safe per-owner quota check."""
    entity_id = validate_entity_id(entity_id)
    actor_id = sanitize_str(str(user.get("id") or ""))[:80]
    clean = sanitize_json(data)
    if not isinstance(clean, dict):
        raise HTTPException(status_code=400, detail="Campaign data must be an object")
    requested_content = {
        key: clean[key] for key in AD_CAMPAIGN_ALLOWED_FIELDS if key in clean
    }
    now = now_ms()
    clean["id"] = entity_id
    clean["_created"] = now
    clean["_lastModified"] = now
    clean["createdBy"] = actor_id
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_ENTITY_PATCH_LOCK
    with guard:
        with db_conn() as conn:
            _ad_campaign_lock_owner_conn(conn, actor_id, postgres=postgres)
            existing = conn.execute(
                text(
                    "SELECT data_json,deleted,created_at,created_by,last_modified "
                    "FROM entities WHERE type=:type AND id=:id LIMIT 1"
                ),
                {"type": AD_CAMPAIGN_COLLECTION, "id": entity_id},
            ).mappings().first()
            if existing:
                existing_data = json_loads(existing["data_json"]) or {}
                existing_content = {
                    key: existing_data[key]
                    for key in AD_CAMPAIGN_ALLOWED_FIELDS
                    if key in existing_data
                }
                if (
                    not bool(existing["deleted"])
                    and str(existing.get("created_by") or "") == actor_id
                    and str(existing_data.get("status") or "Draft") == "Draft"
                    and existing_content == requested_content
                ):
                    # POST uses a caller-stable campaign id and is retried on
                    # response loss. Return the first committed draft instead
                    # of creating a ghost record plus a misleading 409.
                    return {
                        "id": entity_id,
                        "type": AD_CAMPAIGN_COLLECTION,
                        "deleted": False,
                        "createdAt": int(existing["created_at"]),
                        "createdBy": existing.get("created_by"),
                        "lastModified": int(existing["last_modified"]),
                        "data": existing_data,
                        "_replayed": True,
                    }
                raise HTTPException(status_code=409, detail="ID already exists")
            _enforce_ad_campaign_mutation_rate(user)
            _enforce_ad_campaign_owner_quota_conn(
                conn,
                actor_id,
                clean,
                excluding_id=None,
                creating=True,
            )
            try:
                conn.execute(
                    text(
                        "INSERT INTO entities "
                        "(type,id,data_json,deleted,created_at,created_by,last_modified) "
                        "VALUES (:type,:id,:data_json,false,:created_at,:created_by,:last_modified)"
                    ),
                    {
                        "type": AD_CAMPAIGN_COLLECTION,
                        "id": entity_id,
                        "data_json": json_dumps(clean),
                        "created_at": now,
                        "created_by": actor_id,
                        "last_modified": now,
                    },
                )
            except IntegrityError:
                raise HTTPException(status_code=409, detail="ID already exists")
    return {
        "id": entity_id,
        "type": AD_CAMPAIGN_COLLECTION,
        "deleted": False,
        "createdAt": now,
        "createdBy": actor_id,
        "lastModified": now,
        "data": clean,
    }


def _soft_delete_ad_campaign_atomic(
    user: dict[str, Any], campaign_id: str
) -> dict[str, Any]:
    """Delete an editable request atomically with its workflow-state check.

    Creative bytes are removed from the tombstone so soft deletion does not
    become unbounded hidden blob storage.
    """
    campaign_id = validate_entity_id(campaign_id)
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_ENTITY_PATCH_LOCK
    # The wallet lock too (SQLite): the orphan-payment release inside must be
    # serialized against a concurrent approval capture, or a capture landing
    # after the release scan would be stranded by the tombstone.
    wallet_guard = nullcontext() if postgres else _SQLITE_WALLET_LOCK
    with guard, wallet_guard:
        with db_conn() as conn:
            suffix = " FOR UPDATE" if postgres else ""
            row = conn.execute(
                text(
                    "SELECT id,data_json,deleted,created_at,created_by,last_modified "
                    "FROM entities WHERE type=:type AND id=:id LIMIT 1" + suffix
                ),
                {"type": AD_CAMPAIGN_COLLECTION, "id": campaign_id},
            ).mappings().first()
            if not row:
                raise HTTPException(status_code=404, detail="Campaign request not found")
            data = json_loads(row["data_json"]) or {}
            creator = str(row.get("created_by") or data.get("createdBy") or "")
            private = str(data.get("status") or "Draft") not in REVIEWER_VISIBLE_STATUSES
            if private and creator != str(user.get("id") or "") and str(user.get("role") or "").lower() != "admin":
                # The same rule as the single GET, PATCH, review and stop: a customer's private draft (or its
                # tombstone) does not exist for staff. A "delete" grant archived it for good, photos stripped,
                # and without the grant a 403 told an existing draft from an unknown id (404).
                raise HTTPException(status_code=404, detail="Campaign request not found")
            if not user_has_permission(
                user,
                AD_CAMPAIGN_COLLECTION,
                "delete",
                record_creator_id=creator,
            ):
                raise HTTPException(status_code=403, detail="Forbidden")
            if bool(row["deleted"]):
                # DELETE is retried on response loss. Returning the existing
                # tombstone makes that replay idempotent without disclosing a
                # row to anyone who did not pass the ownership check above.
                return {
                    "id": campaign_id,
                    "lastModified": int(row["last_modified"]),
                    "createdBy": row.get("created_by"),
                    "replayed": True,
                }
            _enforce_ad_campaign_mutation_rate(user)
            if (
                str(user.get("role") or "").lower() != "admin"
                and str(data.get("status") or "Draft") not in AD_CAMPAIGN_DELETABLE_STATUSES
            ):
                raise HTTPException(
                    status_code=409,
                    detail="Submitted campaigns cannot be deleted while under review",
                )
            if str(data.get("status") or "") not in {"Approved", "Stopped"}:
                # Archiving a Submitted, Rejected or Changes Requested campaign:
                # refund any capture a crashed approval left for its cycle, or
                # the customer's money is stranded forever (idempotent, no-op).
                # A Stopped cycle was settled by the stop itself (refund 0 when
                # the budget was spent) - never "orphaned".
                released = release_open_campaign_capture(
                    conn, _WALLET_PAYMENTS_CTX, {**data, "id": campaign_id},
                    str(user.get("id") or "system"),
                )
                if released:  # audited (kept forever) like every release door, on this transaction
                    audit(str(user.get("id") or "system"), "wallet_release", AD_CAMPAIGN_COLLECTION, campaign_id,
                          f"Returned an orphan capture for {campaign_id}",
                          {"transactionId": released, "source": "archive", "status": str(data.get("status") or "")}, conn=conn)
            if (
                str(data.get("status") or "") == "Approved"
                and campaign_capture_open_minor(conn, _WALLET_PAYMENTS_CTX, {**data, "id": campaign_id}) > 0
            ):
                # The tombstone would close the only refund door (stop → 404).
                raise HTTPException(
                    status_code=409,
                    detail="Stop the campaign first so the unspent budget returns to the wallet, then archive it",
                )
            data.pop("creativeImages", None)
            modified = max(now_ms(), int(row["last_modified"]) + 1)
            data["id"] = campaign_id
            data["_lastModified"] = modified
            data["_deleted"] = True
            result = conn.execute(
                text(
                    "UPDATE entities SET data_json=:data_json,deleted=true,last_modified=:modified "
                    "WHERE type=:type AND id=:id AND last_modified=:baseline"
                ),
                {
                    "data_json": json_dumps(data),
                    "modified": modified,
                    "type": AD_CAMPAIGN_COLLECTION,
                    "id": campaign_id,
                    "baseline": int(row["last_modified"]),
                },
            )
            if result.rowcount != 1:
                raise HTTPException(status_code=409, detail="Conflict: record has changed")
            return {
                "id": campaign_id,
                "lastModified": modified,
                "createdBy": row.get("created_by"),
                "replayed": False,
            }


# Campaign field validation lives in server/systems/ads_studio/ad_campaign_fields.py (moved
# verbatim to keep this file under its line cap). These bindings preserve the
# historical private names, so every call site in this module is unchanged.
_AD_CAMPAIGN_FIELDS_CTX = {
    "sanitize_str": sanitize_str,
    "sanitize_json": sanitize_json,
    "validate_entity_id": validate_entity_id,
    "max_data_url_length": MAX_DATA_URL_LENGTH,
    "allowed_fields": AD_CAMPAIGN_ALLOWED_FIELDS,
}
_validate_ad_campaign_image_source = validate_ad_campaign_image_source


def _prepare_ad_campaign_fields(
    raw_data: Any, *, strict: bool, reject_unknown: bool = False, trusted_media: bool = False
) -> dict[str, Any]:
    return prepare_ad_campaign_fields(
        raw_data, strict=strict, reject_unknown=reject_unknown,
        trusted_media=trusted_media, ctx=_AD_CAMPAIGN_FIELDS_CTX,
    )


def _clothes_money(value: Any, field: str) -> float:
    if isinstance(value, bool):
        raise HTTPException(status_code=400, detail=f"{field} must be a non-negative number")
    try:
        amount = float(value or 0)
    except (TypeError, ValueError, OverflowError):
        raise HTTPException(status_code=400, detail=f"{field} must be a non-negative number")
    if not math.isfinite(amount) or amount < 0 or amount > MAX_FINANCIAL_AMOUNT:
        raise HTTPException(status_code=400, detail=f"Invalid {field}")
    return round(amount, 2)


def _clothes_variant_key(color: Any, size: Any) -> tuple[str, str]:
    return (str(color or "").strip().lower(), str(size or "").strip().lower())


def _clothes_find_variant(product_data: dict[str, Any], color: Any, size: Any) -> dict[str, Any] | None:
    variants = product_data.get("variants")
    if not isinstance(variants, list):
        return None
    wanted = _clothes_variant_key(color, size)
    for variant in variants:
        if isinstance(variant, dict) and _clothes_variant_key(variant.get("color"), variant.get("size")) == wanted:
            return variant
    return None


def _clothes_lock_row(
    conn: Any,
    collection: str,
    entity_id: str,
    *,
    postgres: bool,
) -> Any | None:
    suffix = " FOR UPDATE" if postgres else ""
    return conn.execute(
        text(
            "SELECT type, id, data_json, deleted, created_at, created_by, last_modified "
            "FROM entities WHERE type=:type AND id=:id LIMIT 1" + suffix
        ),
        {"type": collection, "id": entity_id},
    ).mappings().first()


def _clothes_require_permission(
    actor: dict[str, Any], module: str, action: str, creator_id: Any = None
) -> None:
    if not user_has_permission(
        actor,
        module,
        action,
        record_creator_id=str(creator_id or ""),
    ):
        raise HTTPException(status_code=403, detail="Forbidden")


def _clothes_write_row(
    conn: Any,
    row: Any,
    data: dict[str, Any],
    *,
    deleted: bool | None = None,
) -> dict[str, Any]:
    baseline = int(row["last_modified"])
    modified = max(now_ms(), baseline + 1)
    next_deleted = bool(row["deleted"]) if deleted is None else bool(deleted)
    clean = sanitize_json(data or {}) or {}
    clean["id"] = str(row["id"])
    clean["_created"] = clean.get("_created") or int(row["created_at"])
    clean["_lastModified"] = modified
    clean["_deleted"] = next_deleted
    if row.get("created_by") is not None:
        clean["createdBy"] = str(row["created_by"])
    else:
        clean.pop("createdBy", None)
    result = conn.execute(
        text(
            "UPDATE entities SET data_json=:data, deleted=:deleted, last_modified=:modified "
            "WHERE type=:type AND id=:id AND last_modified=:baseline"
        ),
        {
            "data": json_dumps(clean),
            "deleted": next_deleted,
            "modified": modified,
            "type": str(row["type"]),
            "id": str(row["id"]),
            "baseline": baseline,
        },
    )
    if result.rowcount != 1:
        raise HTTPException(status_code=409, detail="Conflict: record has changed")
    return {
        "id": str(row["id"]),
        "type": str(row["type"]),
        "deleted": next_deleted,
        "createdAt": int(row["created_at"]),
        "createdBy": row.get("created_by"),
        "lastModified": modified,
        "data": clean,
    }


def _clothes_parse_order_lines(raw_lines: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_lines, list) or not raw_lines or len(raw_lines) > 500:
        raise HTTPException(status_code=400, detail="Order must contain 1-500 lines")
    parsed: list[dict[str, Any]] = []
    total_qty = 0
    for index, raw in enumerate(raw_lines):
        if not isinstance(raw, dict):
            raise HTTPException(status_code=400, detail=f"Invalid order line {index + 1}")
        product_id = validate_entity_id(raw.get("productId"))
        qty_raw = raw.get("qty")
        if isinstance(qty_raw, bool):
            raise HTTPException(status_code=400, detail=f"Invalid quantity on line {index + 1}")
        try:
            qty = int(qty_raw)
        except (TypeError, ValueError, OverflowError):
            raise HTTPException(status_code=400, detail=f"Invalid quantity on line {index + 1}")
        if qty <= 0 or qty > 1_000_000 or str(qty) != str(qty_raw).strip():
            raise HTTPException(status_code=400, detail=f"Invalid quantity on line {index + 1}")
        total_qty += qty
        if total_qty > 10_000_000:
            raise HTTPException(status_code=400, detail="Order quantity is too large")
        parsed.append(
            {
                "productId": product_id,
                "color": sanitize_str(str(raw.get("color") or ""), 60),
                "size": sanitize_str(str(raw.get("size") or ""), 60),
                "qty": qty,
                "priceLYD": _clothes_money(raw.get("priceLYD"), f"line {index + 1} priceLYD"),
            }
        )
    return parsed


def _clothes_load_products_for_update(
    conn: Any,
    product_ids: set[str],
    actor: dict[str, Any],
    *,
    postgres: bool,
) -> dict[str, tuple[Any, dict[str, Any]]]:
    products: dict[str, tuple[Any, dict[str, Any]]] = {}
    for product_id in sorted(product_ids):
        row = _clothes_lock_row(conn, "clothesProducts", product_id, postgres=postgres)
        if not row:
            continue
        _clothes_require_permission(actor, "clothesProducts", "edit", row.get("created_by"))
        data = json_loads(row.get("data_json") or "{}") or {}
        if not isinstance(data, dict):
            data = {}
        products[product_id] = (row, data)
    return products


def _clothes_restore_order_stock(
    lines: Any,
    products: dict[str, tuple[Any, dict[str, Any]]],
    changed: set[str],
) -> None:
    if not isinstance(lines, list):
        raise HTTPException(status_code=409, detail="Order stock history is invalid")
    for line in lines:
        if not isinstance(line, dict):
            raise HTTPException(status_code=409, detail="Order stock history is invalid")
        product_id = str(line.get("productId") or "")
        product_entry = products.get(product_id)
        if not product_entry or bool(product_entry[0]["deleted"]):
            continue  # the product was deleted: nothing to put back (the delete dialog promised exactly this)
        variant = _clothes_find_variant(product_entry[1], line.get("color"), line.get("size"))
        try:
            ordered = int(line.get("qty") or 0)
            deducted = int(line.get("deductedQty", ordered))
            available = int(variant.get("qty") or 0) if variant else 0
        except (TypeError, ValueError, OverflowError):
            raise HTTPException(status_code=409, detail="Order stock history is invalid")
        if deducted <= 0:
            continue  # a local-mode oversell never took stock
        if not variant:
            # The variant was renamed or removed while this order held its pieces:
            # they come back under the original name rather than vanishing.
            product_entry[1].setdefault("variants", []).append(
                {"color": str(line.get("color") or ""), "size": str(line.get("size") or ""), "qty": deducted}
            )
            changed.add(product_id)
            continue
        if ordered <= 0 or deducted > ordered or available < 0:
            raise HTTPException(status_code=409, detail="Order stock history is invalid")
        variant["qty"] = available + deducted
        changed.add(product_id)


def _clothes_deduct_order_stock(
    lines: list[dict[str, Any]],
    products: dict[str, tuple[Any, dict[str, Any]]],
    changed: set[str],
) -> None:
    for line in lines:
        product_id = line["productId"]
        product_entry = products.get(product_id)
        if not product_entry or bool(product_entry[0]["deleted"]):
            raise HTTPException(status_code=404, detail=f"Product not found: {product_id}")
        variant = _clothes_find_variant(product_entry[1], line.get("color"), line.get("size"))
        if not variant:
            raise HTTPException(status_code=409, detail=f"Product variant is unavailable: {product_id}")
        available = max(0, int(variant.get("qty") or 0))
        qty = int(line["qty"])
        if available < qty:
            raise HTTPException(
                status_code=409,
                detail=f"Insufficient stock for {product_id}: {available} available, {qty} requested",
            )
        variant["qty"] = available - qty
        line["deductedQty"] = qty
        changed.add(product_id)


def _clothes_normalize_order_payload(
    raw_data: dict[str, Any],
    lines: list[dict[str, Any]],
    products: dict[str, tuple[Any, dict[str, Any]]],
    old_data: dict[str, Any] | None,
) -> dict[str, Any]:
    unknown = set(raw_data.keys()) - _CLOTHES_ORDER_EDITABLE_FIELDS
    if unknown:
        raise HTTPException(status_code=400, detail=f"Server-controlled order fields: {', '.join(sorted(unknown))}")
    customer_name = sanitize_str(str(raw_data.get("customerName") or ""), 120)
    if not customer_name:
        raise HTTPException(status_code=400, detail="customerName is required")

    snapshots: dict[tuple[str, str, str], list[float]] = {}
    for old_line in (old_data or {}).get("lines", []) if isinstance((old_data or {}).get("lines"), list) else []:
        if not isinstance(old_line, dict):
            continue
        key = (
            str(old_line.get("productId") or ""),
            *_clothes_variant_key(old_line.get("color"), old_line.get("size")),
        )
        snapshots.setdefault(key, []).append(_clothes_money(old_line.get("costUSDAtSale"), "costUSDAtSale"))

    for line in lines:
        key = (line["productId"], *_clothes_variant_key(line.get("color"), line.get("size")))
        prior = snapshots.get(key) or []
        if prior:
            line["costUSDAtSale"] = prior.pop(0)
        else:
            product_entry = products.get(line["productId"])
            if not product_entry or bool(product_entry[0]["deleted"]):
                raise HTTPException(status_code=404, detail=f"Product not found: {line['productId']}")
            line["costUSDAtSale"] = _clothes_money(product_entry[1].get("costUSD"), "product costUSD")

    delivery_fee = _clothes_money(raw_data.get("deliveryFeeLYD"), "deliveryFeeLYD")
    goods_total = round(sum(int(line["qty"]) * float(line["priceLYD"]) for line in lines), 2)
    total = round(goods_total + delivery_fee, 2)
    payment_status = str(raw_data.get("paymentStatus") or "Not Paid")
    if payment_status not in CLOTHES_PAYMENT_STATUSES:
        raise HTTPException(status_code=400, detail="Invalid paymentStatus")
    amount_paid = _clothes_money(raw_data.get("amountPaidLYD"), "amountPaidLYD")
    recorded_paid = _clothes_money((old_data or {}).get("amountPaidLYD"), "amountPaidLYD") if old_data else 0.0
    if payment_status == "Paid" and old_data and str(old_data.get("paymentStatus") or "") == "Paid":
        # The customer paid the OLD total; a bigger order means more to
        # collect, not more collected. Keep the recorded amount and downgrade
        # - unless what was collected already covers the new total.
        old_total = round(
            sum(int(line.get("qty") or 0) * float(line.get("priceLYD") or 0) for line in (old_data.get("lines") or []) if isinstance(line, dict))
            + _clothes_money(old_data.get("deliveryFeeLYD"), "deliveryFeeLYD"), 2)
        if total > old_total + 0.005 and recorded_paid < total - 0.005:
            payment_status = "Partially Paid"
            amount_paid = recorded_paid
    if payment_status == "Paid":
        # Recorded money is never erased by a payment flip or a re-price: a
        # smaller total leaves the difference owed back (refundDueLYD).
        amount_paid = max(total, recorded_paid) if old_data else total
    elif payment_status == "Not Paid":
        amount_paid = 0.0
    elif amount_paid > total and not (old_data and recorded_paid >= amount_paid):
        raise HTTPException(status_code=400, detail="amountPaidLYD cannot exceed the order total")
    elif total > 0 and amount_paid >= total - 0.005:
        payment_status = "Paid"  # the whole total (or more) is collected: nothing is left to collect
    refund_due = round(max(0.0, amount_paid - total), 2)  # once, after every branch

    paid_at = (old_data or {}).get("paidAt")
    if payment_status == "Paid" and not paid_at:
        paid_at = _iso_utc()
    if payment_status == "Not Paid":
        paid_at = None  # a mistaken "Paid" must not keep its date (same rule as deliveredAt)
    return {
        "refundDueLYD": refund_due,
        "customerName": customer_name,
        "customerPhone": sanitize_str(str(raw_data.get("customerPhone") or ""), 40),
        "note": sanitize_str(str(raw_data.get("note") or ""), 500),
        "lines": lines,
        "deliveryFeeLYD": delivery_fee,
        "paymentStatus": payment_status,
        "amountPaidLYD": amount_paid,
        "paymentMethod": sanitize_str(str(raw_data.get("paymentMethod") or ""), 60),
        "paidAt": paid_at,
    }


def _clothes_read_mutation_result(
    conn: Any, marker: dict[str, Any], actor: dict[str, Any]
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    marker_data = marker.get("data") or {}
    order_id = validate_entity_id(marker_data.get("orderId"))
    row = _clothes_lock_row(conn, "clothesOrders", order_id, postgres=False)
    if not row:
        raise HTTPException(status_code=409, detail="Idempotent order result no longer exists")
    # A retry reads CURRENT records, not a frozen response. An old operation
    # key must never retain access after view rights or ownership changes.
    _clothes_require_permission(actor, "clothesOrders", "view", row.get("created_by"))
    order = _entity_from_db_row(row)
    products: list[dict[str, Any]] = []
    for product_id in marker_data.get("updatedProductIds") or []:
        try:
            pid = validate_entity_id(product_id)
        except HTTPException:
            continue
        product_row = _clothes_lock_row(conn, "clothesProducts", pid, postgres=False)
        if product_row and user_has_permission(
            actor, "clothesProducts", "view", record_creator_id=product_row.get("created_by")
        ):
            products.append(_entity_from_db_row(product_row))
    return order, products


def _clothes_mutation_marker_id(namespace: str, idempotency_key: str) -> str:
    digest = hashlib.sha256(
        f"{namespace}\0{idempotency_key}".encode("utf-8")
    ).hexdigest()
    return f"clothes_idem_{digest[:48]}"


def _clothes_get_mutation_marker(
    conn: Any,
    collection: str,
    namespace: str,
    idempotency_key: str,
) -> dict[str, Any] | None:
    marker_id = _clothes_mutation_marker_id(namespace, idempotency_key)
    row = _clothes_lock_row(conn, collection, marker_id, postgres=False)
    return _entity_from_db_row(row) if row else None


def _clothes_order_mutation_atomic(
    actor: dict[str, Any],
    *,
    action: str,
    idempotency_key: str,
    order_id: str | None = None,
    expected_last_modified: int | None = None,
    data: dict[str, Any] | None = None,
    status: str | None = None,
    payment_status: str | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]], bool]:
    actor_id = validate_entity_id(actor.get("id"))
    act = str(action or "")
    if act not in {"create", "update", "status", "payment", "delete"}:
        raise HTTPException(status_code=400, detail="Invalid clothes order action")
    idem = sanitize_str(str(idempotency_key or ""), 120)
    if len(idem) < 8:
        raise HTTPException(status_code=400, detail="idempotencyKey is required (minimum 8 characters)")
    # A retry with the same idempotency key must address the same order even
    # when an older client omitted orderId. Deriving the fallback from the key
    # keeps both the request hash and result stable across network retries.
    fallback_id = f"clothes_order_{hashlib.sha256(idem.encode('utf-8')).hexdigest()[:32]}"
    target_id = validate_entity_id(order_id or fallback_id)
    raw_data = data or {}
    if not isinstance(raw_data, dict):
        raise HTTPException(status_code=400, detail="Invalid order data")
    validate_relationship_ids(raw_data, "clothes order")
    clean_data = sanitize_json(raw_data) or {}
    request_payload = {
        "action": act,
        "orderId": target_id,
        "expectedLastModified": expected_last_modified,
        "status": status,
        "paymentStatus": payment_status,
        "data": clean_data,
    }
    request_hash = hashlib.sha256(json_dumps(request_payload).encode("utf-8")).hexdigest()
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_CLOTHES_LOCK

    with guard:
        with db_conn() as conn:
            _lock_idempotency_key(
                conn,
                idem,
                postgres=postgres,
                namespace="clothesOrder",
            )
            prior_marker = _clothes_get_mutation_marker(
                conn, CLOTHES_ORDER_MUTATION_COLLECTION, "order", idem
            )
            if prior_marker:
                marker_data = prior_marker.get("data") or {}
                if (
                    str(marker_data.get("actorId") or "") != actor_id
                    or str(marker_data.get("requestHash") or "") != request_hash
                ):
                    raise HTTPException(status_code=409, detail="Idempotency key was already used")
                order, products = _clothes_read_mutation_result(conn, prior_marker, actor)
                return order, products, True

            order_row = _clothes_lock_row(conn, "clothesOrders", target_id, postgres=postgres)
            order_data = (
                json_loads(order_row.get("data_json") or "{}") or {} if order_row else {}
            )
            if not isinstance(order_data, dict):
                order_data = {}

            if act == "create":
                _clothes_require_permission(actor, "clothesOrders", "add")
                if order_row:
                    raise HTTPException(status_code=409, detail="Order ID already exists")
            else:
                if not order_row or bool(order_row["deleted"]):
                    raise HTTPException(status_code=404, detail="Order not found")
                permission_action = "delete" if act == "delete" else "edit"
                _clothes_require_permission(
                    actor, "clothesOrders", permission_action, order_row.get("created_by")
                )
                if expected_last_modified is None:
                    raise HTTPException(status_code=400, detail="expectedLastModified is required")
                if int(order_row["last_modified"]) != int(expected_last_modified):
                    raise HTTPException(status_code=409, detail="Conflict: order has changed")

            new_lines: list[dict[str, Any]] = []
            if act in {"create", "update"}:
                new_lines = _clothes_parse_order_lines(clean_data.get("lines"))
            old_lines = order_data.get("lines") if isinstance(order_data.get("lines"), list) else []
            product_ids = {
                str(line.get("productId") or "")
                for line in [*old_lines, *new_lines]
                if isinstance(line, dict) and line.get("productId")
            }
            # A payment change moves no stock: it needs no product locks and no
            # product-edit permission on every item of the order.
            products = _clothes_load_products_for_update(
                conn, product_ids if act != "payment" else set(), actor, postgres=postgres
            )
            changed_products: set[str] = set()

            if act == "create":
                normalized = _clothes_normalize_order_payload(clean_data, new_lines, products, None)
                _clothes_deduct_order_stock(new_lines, products, changed_products)
                # The order sequence follows what this user can see: staff who
                # see every order share one sequence; a subscriber who sees
                # only their own orders gets their own, so a new business
                # starts at 1 and never learns other tenants' volume. Deleted
                # orders still count so a number is never reused.
                sees_all_orders = user_has_permission(actor, "clothesOrders", "view")
                order_owner = "global" if sees_all_orders else str(actor.get("id") or "")
                _lock_idempotency_key(
                    conn, f"owner:{order_owner}", postgres=postgres, namespace="clothesOrderNumber"
                )
                max_order_no = 0
                for existing in conn.execute(
                    text(
                        f"SELECT {json_field_sql('orderNo')} AS order_no FROM entities "
                        "WHERE type='clothesOrders'" + ("" if sees_all_orders else " AND created_by=:owner")
                    ),
                    {} if sees_all_orders else {"owner": order_owner},
                ).mappings().all():
                    try:
                        max_order_no = max(max_order_no, int(float(existing.get("order_no") or 0)))
                    except (TypeError, ValueError, OverflowError):
                        pass
                normalized.update(
                    {
                        "orderNo": max_order_no + 1,
                        "status": "New",
                        "stockDeducted": True,
                        "deliveredAt": None,
                        "createdAt": _iso_utc(),
                    }
                )
                order = _insert_entity_in_transaction(
                    conn, "clothesOrders", target_id, normalized, actor_id
                )
            elif act == "update":
                if str(order_data.get("status") or "") not in CLOTHES_ORDER_ACTIVE_STATUSES:
                    raise HTTPException(status_code=409, detail="Returned/Canceled orders cannot be edited")
                if order_data.get("stockDeducted") is not True:
                    raise HTTPException(status_code=409, detail="Active order stock state is inconsistent")
                normalized = _clothes_normalize_order_payload(clean_data, new_lines, products, order_data)
                _stock_before = {pid: json_dumps(entry[1].get("variants")) for pid, entry in products.items()}
                _clothes_restore_order_stock(old_lines, products, changed_products)
                _clothes_deduct_order_stock(new_lines, products, changed_products)
                for pid in list(changed_products):  # a phone-number fix must not conflict a colleague's product edit
                    if json_dumps(products[pid][1].get("variants")) == _stock_before.get(pid):
                        changed_products.discard(pid)
                next_order = dict(order_data)
                next_order.update(normalized)
                next_order["stockDeducted"] = True
                order = _clothes_write_row(conn, order_row, next_order)
            elif act == "status":
                next_status = str(status or "")
                if next_status not in CLOTHES_ORDER_STATUSES:
                    raise HTTPException(status_code=400, detail="Invalid order status")
                current_status = str(order_data.get("status") or "")
                if current_status not in CLOTHES_ORDER_STATUSES:
                    raise HTTPException(status_code=409, detail="Order has an invalid current status")
                was_active = current_status in CLOTHES_ORDER_ACTIVE_STATUSES
                will_be_active = next_status in CLOTHES_ORDER_ACTIVE_STATUSES
                next_order = dict(order_data)
                if was_active and not will_be_active:
                    if order_data.get("stockDeducted") is True:
                        _clothes_restore_order_stock(old_lines, products, changed_products)
                    next_order["stockDeducted"] = False
                elif not was_active and will_be_active:
                    if order_data.get("stockDeducted") is True:
                        raise HTTPException(status_code=409, detail="Inactive order stock state is inconsistent")
                    reactivated_lines = [dict(line) for line in old_lines if isinstance(line, dict)]
                    _clothes_deduct_order_stock(reactivated_lines, products, changed_products)
                    next_order["lines"] = reactivated_lines
                    next_order["stockDeducted"] = True
                next_order["status"] = next_status
                if next_status == "Delivered" and not next_order.get("deliveredAt"):
                    next_order["deliveredAt"] = _iso_utc()
                elif next_status != "Delivered":
                    next_order["deliveredAt"] = None  # a job moved back is not delivered; a re-delivery gets a fresh stamp
                order = _clothes_write_row(conn, order_row, next_order)
            elif act == "payment":
                next_payment = str(payment_status or "")
                if next_payment not in CLOTHES_PAYMENT_STATUSES:
                    raise HTTPException(status_code=400, detail="Invalid payment status")
                next_order = dict(order_data)
                total = round(
                    sum(
                        max(0, int(line.get("qty") or 0)) * float(line.get("priceLYD") or 0)
                        for line in old_lines
                        if isinstance(line, dict)
                    )
                    + float(order_data.get("deliveryFeeLYD") or 0),
                    2,
                )
                next_order["paymentStatus"] = next_payment
                if next_payment == "Paid":
                    next_order["amountPaidLYD"] = max(total, _clothes_money(order_data.get("amountPaidLYD"), "amountPaidLYD"))  # recorded money stays
                    next_order["paidAt"] = next_order.get("paidAt") or _iso_utc()
                elif next_payment == "Not Paid":
                    next_order["amountPaidLYD"] = 0.0
                    next_order["paidAt"] = None
                elif clean_data.get("amountPaidLYD") is not None:
                    partial = _clothes_money(clean_data.get("amountPaidLYD"), "amountPaidLYD")
                    if partial > total:
                        raise HTTPException(status_code=400, detail="amountPaidLYD cannot exceed the order total")
                    next_order["amountPaidLYD"] = partial
                if next_payment == "Partially Paid" and total > 0 and float(next_order.get("amountPaidLYD") or 0) >= total - 0.005:
                    next_order["paymentStatus"] = "Paid"  # the whole total is collected: not a partial payment
                    next_order["paidAt"] = next_order.get("paidAt") or _iso_utc()
                next_order["refundDueLYD"] = round(max(0.0, float(next_order.get("amountPaidLYD") or 0) - total), 2)
                order = _clothes_write_row(conn, order_row, next_order)
            else:
                if order_data.get("stockDeducted") is True:
                    _clothes_restore_order_stock(old_lines, products, changed_products)
                next_order = dict(order_data)
                next_order["stockDeducted"] = False
                order = _clothes_write_row(conn, order_row, next_order, deleted=True)

            updated_products: list[dict[str, Any]] = []
            for product_id in sorted(changed_products):
                product_row, product_data = products[product_id]
                updated_products.append(
                    _clothes_write_row(conn, product_row, product_data)
                )

            _insert_entity_in_transaction(
                conn,
                CLOTHES_ORDER_MUTATION_COLLECTION,
                _clothes_mutation_marker_id("order", idem),
                {
                    "actorId": actor_id,
                    "idempotencyKey": idem,
                    "requestHash": request_hash,
                    "action": act,
                    "orderId": target_id,
                    "updatedProductIds": sorted(changed_products),
                    "createdAt": _iso_utc(),
                },
                actor_id,
            )
            return order, updated_products, False


@app.post(
    "/api/clothes/orders/mutate",
    response_model=ClothesOrderMutationResponse,
)
def mutate_clothes_order(
    body: ClothesOrderMutationRequest,
    request: Request,
    user: dict[str, Any] = Depends(current_user),
):
    require_same_origin(request)
    _require_clothes_subscription(user)
    order, updated_products, replayed = _clothes_order_mutation_atomic(
        user,
        action=body.action,
        idempotency_key=body.idempotencyKey,
        order_id=body.orderId,
        expected_last_modified=body.expectedLastModified,
        data=body.data,
        status=body.status,
        payment_status=body.paymentStatus,
    )
    if not replayed:
        audit(
            str(user.get("id")),
            body.action,
            "clothesOrders",
            order["id"],
            f"Clothes order {body.action}",
            {"updatedProducts": [product["id"] for product in updated_products]},
        )
    return ClothesOrderMutationResponse(
        order=EntityResponse(**order),
        updatedProducts=[EntityResponse(**product) for product in updated_products],
        replayed=replayed,
    )


def _clothes_parse_shipment_lines(raw_lines: Any) -> list[dict[str, Any]]:
    """Validate persisted shipment lines before they can affect inventory."""
    if not isinstance(raw_lines, list) or not raw_lines or len(raw_lines) > 500:
        raise HTTPException(status_code=409, detail="Shipment has invalid inventory lines")
    parsed: list[dict[str, Any]] = []
    total_qty = 0
    for index, raw in enumerate(raw_lines):
        if not isinstance(raw, dict):
            raise HTTPException(status_code=409, detail=f"Invalid shipment line {index + 1}")
        product_id = validate_entity_id(raw.get("productId"))
        qty_raw = raw.get("qty")
        if isinstance(qty_raw, bool):
            raise HTTPException(status_code=409, detail=f"Invalid quantity on shipment line {index + 1}")
        try:
            qty = int(qty_raw)
        except (TypeError, ValueError, OverflowError):
            raise HTTPException(status_code=409, detail=f"Invalid quantity on shipment line {index + 1}")
        if qty <= 0 or qty > 1_000_000 or str(qty) != str(qty_raw).strip():
            raise HTTPException(status_code=409, detail=f"Invalid quantity on shipment line {index + 1}")
        total_qty += qty
        if total_qty > 10_000_000:
            raise HTTPException(status_code=409, detail="Shipment quantity is too large")
        parsed.append(
            {
                "productId": product_id,
                "color": sanitize_str(str(raw.get("color") or ""), 60),
                "size": sanitize_str(str(raw.get("size") or ""), 60),
                "qty": qty,
            }
        )
    return parsed


def _clothes_apply_shipment_stock(
    lines: list[dict[str, Any]],
    products: dict[str, tuple[Any, dict[str, Any]]],
    changed: set[str],
    *,
    receive: bool,
) -> None:
    for line in lines:
        product_id = line["productId"]
        product_entry = products.get(product_id)
        if not product_entry or bool(product_entry[0]["deleted"]):
            raise HTTPException(status_code=409, detail=f"Shipment product is missing: {product_id}")
        product_data = product_entry[1]
        variants = product_data.get("variants")
        if not isinstance(variants, list):
            variants = []
            product_data["variants"] = variants
        variant = _clothes_find_variant(product_data, line.get("color"), line.get("size"))
        if not variant:
            if not receive:
                raise HTTPException(
                    status_code=409,
                    detail=f"Cannot un-receive missing product variant: {product_id}",
                )
            variant = {
                "color": line.get("color") or "",
                "size": line.get("size") or "",
                "qty": 0,
            }
            variants.append(variant)
        try:
            available = int(variant.get("qty") or 0)
        except (TypeError, ValueError, OverflowError):
            raise HTTPException(status_code=409, detail=f"Invalid stock quantity: {product_id}")
        if available < 0:
            raise HTTPException(status_code=409, detail=f"Invalid stock quantity: {product_id}")
        qty = int(line["qty"])
        if not receive and available < qty:
            raise HTTPException(
                status_code=409,
                detail=f"Cannot un-receive {product_id}: {available} available, {qty} required",
            )
        variant["qty"] = available + qty if receive else available - qty
        changed.add(product_id)


def _clothes_read_shipment_mutation_result(
    conn: Any, marker: dict[str, Any], actor: dict[str, Any]
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    marker_data = marker.get("data") or {}
    shipment_id = validate_entity_id(marker_data.get("shipmentId"))
    row = _clothes_lock_row(conn, "clothesShipments", shipment_id, postgres=False)
    if not row:
        raise HTTPException(status_code=409, detail="Idempotent shipment result no longer exists")
    _clothes_require_permission(actor, "clothesShipments", "view", row.get("created_by"))
    shipment = _entity_from_db_row(row)
    products: list[dict[str, Any]] = []
    for product_id in marker_data.get("updatedProductIds") or []:
        try:
            pid = validate_entity_id(product_id)
        except HTTPException:
            continue
        product_row = _clothes_lock_row(conn, "clothesProducts", pid, postgres=False)
        if product_row and user_has_permission(
            actor, "clothesProducts", "view", record_creator_id=product_row.get("created_by")
        ):
            products.append(_entity_from_db_row(product_row))
    return shipment, products


def _clothes_shipment_mutation_atomic(
    actor: dict[str, Any],
    *,
    action: str,
    idempotency_key: str,
    shipment_id: str,
    expected_last_modified: int,
    status: str | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]], bool]:
    actor_id = validate_entity_id(actor.get("id"))
    act = str(action or "")
    if act not in {"status", "delete"}:
        raise HTTPException(status_code=400, detail="Invalid clothes shipment action")
    idem = sanitize_str(str(idempotency_key or ""), 120)
    if len(idem) < 8:
        raise HTTPException(status_code=400, detail="idempotencyKey is required (minimum 8 characters)")
    target_id = validate_entity_id(shipment_id)
    request_payload = {
        "action": act,
        "shipmentId": target_id,
        "expectedLastModified": expected_last_modified,
        "status": status,
    }
    request_hash = hashlib.sha256(json_dumps(request_payload).encode("utf-8")).hexdigest()
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_CLOTHES_LOCK

    with guard:
        with db_conn() as conn:
            _lock_idempotency_key(conn, idem, postgres=postgres, namespace="clothesShipment")
            prior_marker = _clothes_get_mutation_marker(
                conn, CLOTHES_SHIPMENT_MUTATION_COLLECTION, "shipment", idem
            )
            if prior_marker:
                marker_data = prior_marker.get("data") or {}
                if (
                    str(marker_data.get("actorId") or "") != actor_id
                    or str(marker_data.get("requestHash") or "") != request_hash
                ):
                    raise HTTPException(status_code=409, detail="Idempotency key was already used")
                shipment, products = _clothes_read_shipment_mutation_result(conn, prior_marker, actor)
                return shipment, products, True

            shipment_row = _clothes_lock_row(
                conn, "clothesShipments", target_id, postgres=postgres
            )
            if not shipment_row or bool(shipment_row["deleted"]):
                raise HTTPException(status_code=404, detail="Shipment not found")
            permission_action = "delete" if act == "delete" else "edit"
            _clothes_require_permission(
                actor,
                "clothesShipments",
                permission_action,
                shipment_row.get("created_by"),
            )
            if int(shipment_row["last_modified"]) != int(expected_last_modified):
                raise HTTPException(status_code=409, detail="Conflict: shipment has changed")
            shipment_data = json_loads(shipment_row.get("data_json") or "{}") or {}
            if not isinstance(shipment_data, dict):
                raise HTTPException(status_code=409, detail="Shipment data is invalid")

            current_status = str(shipment_data.get("status") or "")
            stock_applied = shipment_data.get("stockApplied") is True
            if current_status not in CLOTHES_SHIPMENT_STATUSES:
                raise HTTPException(status_code=409, detail="Shipment has an invalid current status")
            if (current_status == "Received") != stock_applied:
                raise HTTPException(status_code=409, detail="Shipment stock state is inconsistent")

            changed_products: set[str] = set()
            products: dict[str, tuple[Any, dict[str, Any]]] = {}
            next_shipment = dict(shipment_data)
            if act == "delete":
                if current_status == "Received" or stock_applied:
                    raise HTTPException(
                        status_code=409,
                        detail="A received shipment must be un-received before deletion",
                    )
                shipment = _clothes_write_row(
                    conn, shipment_row, next_shipment, deleted=True
                )
            else:
                next_status = str(status or "")
                if next_status not in CLOTHES_SHIPMENT_STATUSES:
                    raise HTTPException(status_code=400, detail="Invalid shipment status")
                if next_status != current_status and (
                    next_status == "Received" or current_status == "Received"
                ):
                    lines = _clothes_parse_shipment_lines(shipment_data.get("lines"))
                    products = _clothes_load_products_for_update(
                        conn,
                        {line["productId"] for line in lines},
                        actor,
                        postgres=postgres,
                    )
                    if next_status == "Received":
                        _clothes_apply_shipment_stock(
                            lines, products, changed_products, receive=True
                        )
                        next_shipment["stockApplied"] = True
                        next_shipment["receivedAt"] = _iso_utc()
                    else:
                        _clothes_apply_shipment_stock(
                            lines, products, changed_products, receive=False
                        )
                        next_shipment["stockApplied"] = False
                        next_shipment["receivedAt"] = None
                next_shipment["status"] = next_status
                shipment = _clothes_write_row(conn, shipment_row, next_shipment)

            updated_products: list[dict[str, Any]] = []
            for product_id in sorted(changed_products):
                product_row, product_data = products[product_id]
                updated_products.append(_clothes_write_row(conn, product_row, product_data))

            _insert_entity_in_transaction(
                conn,
                CLOTHES_SHIPMENT_MUTATION_COLLECTION,
                _clothes_mutation_marker_id("shipment", idem),
                {
                    "actorId": actor_id,
                    "idempotencyKey": idem,
                    "requestHash": request_hash,
                    "action": act,
                    "shipmentId": target_id,
                    "updatedProductIds": sorted(changed_products),
                    "createdAt": _iso_utc(),
                },
                actor_id,
            )
            return shipment, updated_products, False


def _clothes_referenced_variant_keys(
    conn: Any,
    product_id: str,
    candidate_keys: set[tuple[str, str]],
) -> set[tuple[str, str]]:
    """Return product variants still referenced by order/shipment history."""
    if not candidate_keys:
        return set()
    found: set[tuple[str, str]] = set()
    rows = conn.execute(
        text(
            "SELECT type, data_json FROM entities "
            "WHERE type IN ('clothesOrders','clothesShipments') AND deleted=false"
        )
    ).mappings().all()
    for row in rows:
        record = json_loads(row.get("data_json") or "{}") or {}
        if not isinstance(record, dict):
            continue
        lines = record.get("lines")
        if not isinstance(lines, list):
            continue
        for line in lines:
            if not isinstance(line, dict) or str(line.get("productId") or "") != product_id:
                continue
            key = _clothes_variant_key(line.get("color"), line.get("size"))
            if key in candidate_keys:
                found.add(key)
    return found


def _clothes_product_is_referenced(conn: Any, product_id: str) -> bool:
    rows = conn.execute(
        text(
            "SELECT data_json FROM entities "
            "WHERE type IN ('clothesOrders','clothesShipments') AND deleted=false"
        )
    ).mappings().all()
    for row in rows:
        record = json_loads(row.get("data_json") or "{}") or {}
        for line in record.get("lines") if isinstance(record, dict) and isinstance(record.get("lines"), list) else []:
            if isinstance(line, dict) and str(line.get("productId") or "") == product_id:
                return True
    return False


def _clothes_validate_variants(raw_variants: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_variants, list) or len(raw_variants) > 2000:
        raise HTTPException(status_code=400, detail="variants must be a list of at most 2000 items")
    variants: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for index, raw in enumerate(raw_variants):
        if not isinstance(raw, dict):
            raise HTTPException(status_code=400, detail=f"Invalid product variant {index + 1}")
        color = sanitize_str(str(raw.get("color") or ""), 60)
        size = sanitize_str(str(raw.get("size") or ""), 60)
        key = _clothes_variant_key(color, size)
        if key in seen:
            raise HTTPException(status_code=400, detail="Duplicate product variant")
        seen.add(key)
        qty_raw = raw.get("qty")
        if isinstance(qty_raw, bool):
            raise HTTPException(status_code=400, detail=f"Invalid quantity on variant {index + 1}")
        try:
            qty = int(qty_raw)
        except (TypeError, ValueError, OverflowError):
            raise HTTPException(status_code=400, detail=f"Invalid quantity on variant {index + 1}")
        if qty < 0 or qty > 1_000_000 or str(qty) != str(qty_raw).strip():
            raise HTTPException(status_code=400, detail=f"Invalid quantity on variant {index + 1}")
        clean = sanitize_json(raw) or {}
        clean.update({"color": color, "size": size, "qty": qty})
        variants.append(clean)
    return variants


def _clothes_patch_product_atomic(
    actor: dict[str, Any],
    product_id: str,
    updates: dict[str, Any],
    expected_last_modified: int | None,
) -> dict[str, Any]:
    """Patch product metadata/stock under the same locks as orders/shipments."""
    target_id = validate_entity_id(product_id)
    clean_updates = sanitize_json(updates or {}) or {}
    for key in ["id", "_created", "_lastModified", "createdBy", "createdAt", "creatorId"]:
        clean_updates.pop(key, None)
    if "variants" in clean_updates:
        if expected_last_modified is None:
            raise HTTPException(status_code=400, detail="expectedLastModified is required for stock changes")
        clean_updates["variants"] = _clothes_validate_variants(clean_updates.get("variants"))

    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_CLOTHES_LOCK
    with guard:
        with db_conn() as conn:
            row = _clothes_lock_row(conn, "clothesProducts", target_id, postgres=postgres)
            if not row or bool(row["deleted"]):
                raise HTTPException(status_code=404, detail="Product not found")
            _clothes_require_permission(actor, "clothesProducts", "edit", row.get("created_by"))
            if expected_last_modified is not None and int(row["last_modified"]) != int(expected_last_modified):
                raise HTTPException(status_code=409, detail="Conflict: product has changed")
            product_data = json_loads(row.get("data_json") or "{}") or {}
            if not isinstance(product_data, dict):
                product_data = {}
            if "variants" in clean_updates:
                old_keys = {
                    _clothes_variant_key(item.get("color"), item.get("size"))
                    for item in product_data.get("variants", [])
                    if isinstance(item, dict)
                }
                new_keys = {
                    _clothes_variant_key(item.get("color"), item.get("size"))
                    for item in clean_updates["variants"]
                }
                removed = old_keys - new_keys
                referenced = _clothes_referenced_variant_keys(conn, target_id, removed)
                if referenced:
                    raise HTTPException(
                        status_code=409,
                        detail="A referenced product variant cannot be removed",
                    )
            product_data.update(clean_updates)
            return _clothes_write_row(conn, row, product_data)


def _clothes_delete_product_atomic(actor: dict[str, Any], product_id: str) -> dict[str, Any]:
    target_id = validate_entity_id(product_id)
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_CLOTHES_LOCK
    with guard:
        with db_conn() as conn:
            row = _clothes_lock_row(conn, "clothesProducts", target_id, postgres=postgres)
            if not row or bool(row["deleted"]):
                raise HTTPException(status_code=404, detail="Product not found")
            _clothes_require_permission(actor, "clothesProducts", "delete", row.get("created_by"))
            if _clothes_product_is_referenced(conn, target_id):
                raise HTTPException(status_code=409, detail="A referenced product cannot be deleted")
            data = json_loads(row.get("data_json") or "{}") or {}
            return _clothes_write_row(conn, row, data if isinstance(data, dict) else {}, deleted=True)


def _clothes_validate_and_lock_shipment_products(
    conn: Any,
    raw_lines: Any,
    *,
    postgres: bool,
    actor: dict[str, Any] | None = None,
) -> None:
    try:
        lines = _clothes_parse_shipment_lines(raw_lines)
    except HTTPException as exc:
        raise HTTPException(status_code=400, detail=exc.detail)
    for product_id in sorted({line["productId"] for line in lines}):
        row = _clothes_lock_row(conn, "clothesProducts", product_id, postgres=postgres)
        # Another shop's product reads as missing too: a shipment naming it blocked that shop from
        # ever deleting or emptying its own product (and the different answer told which ids exist).
        visible = actor is None or user_has_permission(actor, "clothesProducts", "view", record_creator_id=str((row or {}).get("created_by") or ""))
        if not row or bool(row["deleted"]) or not visible:
            raise HTTPException(status_code=409, detail=f"Shipment product is missing: {product_id}")


def _clothes_create_inventory_entity_atomic(
    actor: dict[str, Any],
    collection: str,
    entity_id: str,
    data: dict[str, Any],
) -> dict[str, Any]:
    """Create a product/shipment inside the shared inventory lock domain."""
    target_id = validate_entity_id(entity_id)
    clean = sanitize_json(data or {}) or {}
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_CLOTHES_LOCK
    try:
        with guard:
            with db_conn() as conn:
                _lock_idempotency_key(
                    conn, target_id, postgres=postgres, namespace=f"{collection}Create"
                )
                if collection == "clothesProducts":
                    clean["variants"] = _clothes_validate_variants(clean.get("variants", []))
                elif collection == "clothesShipments":
                    clean["status"] = "Ordered"
                    clean["stockApplied"] = False
                    clean["receivedAt"] = None
                    _clothes_validate_and_lock_shipment_products(
                        conn, clean.get("lines"), postgres=postgres, actor=actor
                    )
                else:
                    raise HTTPException(status_code=400, detail="Invalid inventory collection")
                return _insert_entity_in_transaction(
                    conn, collection, target_id, clean, str(actor.get("id") or "system")
                )
    except IntegrityError:
        raise HTTPException(status_code=409, detail="ID already exists")


def _clothes_patch_shipment_atomic(
    actor: dict[str, Any],
    shipment_id: str,
    updates: dict[str, Any],
    expected_last_modified: int | None,
) -> dict[str, Any]:
    target_id = validate_entity_id(shipment_id)
    clean_updates = sanitize_json(updates or {}) or {}
    if set(clean_updates) & {"status", "stockApplied", "receivedAt"}:
        raise HTTPException(
            status_code=405,
            detail="Shipment status must be changed through the transactional clothes API",
        )
    for key in ["id", "_created", "_lastModified", "createdBy", "createdAt", "creatorId"]:
        clean_updates.pop(key, None)
    if expected_last_modified is None:
        raise HTTPException(status_code=400, detail="expectedLastModified is required")
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_CLOTHES_LOCK
    with guard:
        with db_conn() as conn:
            row = _clothes_lock_row(conn, "clothesShipments", target_id, postgres=postgres)
            if not row or bool(row["deleted"]):
                raise HTTPException(status_code=404, detail="Shipment not found")
            _clothes_require_permission(actor, "clothesShipments", "edit", row.get("created_by"))
            if int(row["last_modified"]) != int(expected_last_modified):
                raise HTTPException(status_code=409, detail="Conflict: shipment has changed")
            data = json_loads(row.get("data_json") or "{}") or {}
            if not isinstance(data, dict):
                raise HTTPException(status_code=409, detail="Shipment data is invalid")
            if str(data.get("status") or "") == "Received" or data.get("stockApplied") is True:
                raise HTTPException(status_code=409, detail="A received shipment cannot be edited")
            if "lines" in clean_updates:
                _clothes_validate_and_lock_shipment_products(
                    conn, clean_updates.get("lines"), postgres=postgres, actor=actor
                )
            data.update(clean_updates)
            return _clothes_write_row(conn, row, data)


# ---------------------------------------------------------------------------
# Receipt/ad money operations
# ---------------------------------------------------------------------------

RECEIPT_TRANSFER_MUTATION_COLLECTION = "receiptTransferMutations"
RECEIPT_SETTLEMENT_MUTATION_COLLECTION = "receiptSettlementMutations"
AD_FUNDING_MUTATION_COLLECTION = "adFundingMutations"
AD_STOP_MUTATION_COLLECTION = "adStopMutations"
CUSTOMER_MERGE_MUTATION_COLLECTION = "customerMergeMutations"
FINANCIAL_MUTATION_COLLECTIONS = frozenset(
    {
        RECEIPT_TRANSFER_MUTATION_COLLECTION,
        RECEIPT_SETTLEMENT_MUTATION_COLLECTION,
        RECEIPT_COMPANY_COVERAGE_COLLECTION,
        RECEIPT_COMPANY_COVERAGE_MUTATION_COLLECTION,
        AD_FUNDING_MUTATION_COLLECTION,
        AD_STOP_MUTATION_COLLECTION,
        CUSTOMER_MERGE_MUTATION_COLLECTION,
        FINANCIAL_CLOSE_COLLECTION,
    }
)

# These fields decide how much receipt credit an ad consumes. They may only be
# changed by the transactional endpoints below. Delivery-only fields remain
# available through the generic workflow routes.
AD_FUNDING_FIELDS = frozenset(
    {
        "amountUSD",
        "amountLocal",
        "initialAmountUSD",
        "spentUSD",
        "stoppedAt",
        "manualSpentOverride",
        "finalSpendConfirmedAt",
        "finalSpendConfirmedBy",
        "finalSpendMetaMinorAtConfirmation",
        "finalSpendMetaCurrencyAtConfirmation",
        "stopAllocationBaseline",
        "remainingCustomerInformed",
        "remainingCustomerInformedAt",
        "remainingCustomerInformedBy",
        "receiptAllocations",
        "dueAllocations",
        "mergedPaidAllocations",
        "receiptIds",
        "receiptId",
        "fundingReceiptId",
        "linkedDeliveryReceiptId",
        "dueAmountToUseUSD",
        "dueAmountToUseLYD",
        "hasMergedPaidFunds",
        "isPaid",
        "refundAllocationBaseline",
        "refundDueBaseline",
        "refundDueLegacyLYD",
        "refundBaselinePaymentStatus",
        "preRefundStatus",
        "preRefundSpentUSD",
        "refundType",
        "refundAmount",
        "refundStatus",
        "topUps",
    }
)
RECEIPT_TRANSFER_FIELDS = frozenset(
    {
        "transfers",
        "receiptType",
        "transferFromReceiptId",
        "transferFromCustomerId",
        "sourceReceiptId",
        "sourceCustomerId",
        "toReceiptId",
        "toCustomerId",
    }
)
RECEIPT_CAPACITY_FIELDS = frozenset(
    {
        "amountUSD",
        "amountLocal",
        "debtAmountUSD",
        "debtAmountLocal",
        "exchangeRate",
        "customerId",
        "status",
        "isPaid",
        "payments",
        "plannedPayments",
    }
)


# _financial_minor / _financial_usd moved to financial_core.py.


# _financial_rate / _financial_ad_payment_status moved to financial_core.py.


def _financial_row_data(row: Any) -> dict[str, Any]:
    data = json_loads(row.get("data_json") or "{}") or {}
    if not isinstance(data, dict):
        raise HTTPException(status_code=409, detail="Stored financial record is invalid")
    return data


def _financial_marker_id(namespace: str, idempotency_key: str) -> str:
    digest = hashlib.sha256(f"{namespace}\0{idempotency_key}".encode("utf-8")).hexdigest()
    return f"financial_idem_{digest[:48]}"


def _financial_request_hash(payload: dict[str, Any]) -> str:
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _financial_get_marker(
    conn: Any, collection: str, namespace: str, idempotency_key: str
) -> dict[str, Any] | None:
    row = _clothes_lock_row(
        conn,
        collection,
        _financial_marker_id(namespace, idempotency_key),
        postgres=False,
    )
    return _entity_from_db_row(row) if row else None


def _financial_check_marker(
    marker: dict[str, Any] | None, actor_id: str, request_hash: str
) -> dict[str, Any] | None:
    if not marker:
        return None
    data = marker.get("data") or {}
    if (
        str(data.get("actorId") or "") != actor_id
        or str(data.get("requestHash") or "") != request_hash
    ):
        raise HTTPException(status_code=409, detail="Idempotency key was already used")
    return data


def _financial_insert_marker(
    conn: Any,
    collection: str,
    namespace: str,
    idempotency_key: str,
    actor_id: str,
    request_hash: str,
    result: dict[str, Any],
) -> None:
    _insert_entity_in_transaction(
        conn,
        collection,
        _financial_marker_id(namespace, idempotency_key),
        {
            "actorId": actor_id,
            "requestHash": request_hash,
            "idempotencyKey": idempotency_key,
            **result,
        },
        actor_id,
    )


def _financial_active_rows(conn: Any, collection: str) -> list[Any]:
    """Every live row of a collection, for MONEY MATH ONLY — media stripped.

    These scans run on the write paths while FOR UPDATE locks are held, so
    every byte read here is time other writers spend queued behind the lock.
    The callers only ever read money fields and ids, but the rows carried each
    ad's and receipt's base64 photos — by far the largest part of a row, and
    pure waste to ship and parse. The database drops those keys instead.

    Because the images are missing, a row from here must NEVER be written
    back; doing so would erase the photos. Callers that write re-read the row
    with _clothes_lock_row first (see _financial_release_canceled_due), which
    is also what the row locking requires. server/test_money_scan_projection.py
    pins that the stripped rows give the same answers as the full ones.
    """
    media_fields = INLINE_MEDIA_FIELDS.get(collection) or ()
    columns = "type,id,data_json,deleted,created_at,created_by,last_modified"
    if media_fields:
        dialect = str(get_engine().dialect.name or "")
        projection = _inline_media_sql_projection(collection, dialect)
        if projection is None:
            raise RuntimeError(
                f"Inline-media projection is unavailable for database dialect {dialect!r}"
            )
        data_expression, _media_count_expression = projection
        return conn.execute(
            text(
                f"SELECT type,id,{data_expression} AS data_json,"
                "deleted,created_at,created_by,last_modified "
                "FROM entities WHERE type=:type AND deleted=false"
            ),
            {"type": collection},
        ).mappings().all()
    return conn.execute(
        text(f"SELECT {columns} FROM entities WHERE type=:type AND deleted=false"),
        {"type": collection},
    ).mappings().all()


def _financial_active_row_batches(conn: Any, collection: str, *, batch_size: int = 128):
    return _startup_active_row_batches(
        conn,
        collection,
        dialect=str(get_engine().dialect.name or ""),
        batch_size=batch_size,
    )


def _financial_active_rows_for_receipt_bounded(conn: Any, receipt_id: str) -> list[Any]:
    return _startup_active_rows_for_receipt(
        conn,
        receipt_id,
        row_batches=_financial_active_row_batches,
        row_data=_financial_row_data,
    )
def _financial_allocations(raw: Any, field: str, *, allow_empty: bool = True) -> list[dict[str, Any]]:
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > 500:
        raise HTTPException(status_code=400, detail=f"{field} must be a list")
    totals: dict[str, int] = {}
    for index, entry in enumerate(raw):
        if not isinstance(entry, dict):
            raise HTTPException(status_code=400, detail=f"Invalid {field}[{index}]")
        receipt_id = validate_entity_id(entry.get("receiptId"))
        amount = _financial_minor(entry.get("amountUSD"), f"{field}[{index}].amountUSD")
        if amount <= 0:
            continue
        totals[receipt_id] = totals.get(receipt_id, 0) + amount
        if totals[receipt_id] > 1_000_000_000:
            raise HTTPException(status_code=400, detail=f"Invalid {field} total")
    rows = [
        {"receiptId": receipt_id, "amountUSD": _financial_usd(amount)}
        for receipt_id, amount in sorted(totals.items())
    ]
    if not allow_empty and not rows:
        raise HTTPException(status_code=400, detail=f"{field} must contain funding")
    return rows


# _financial_allocation_map / _financial_legacy_due_receipt_id /
# _financial_ad_general_usage / _financial_ad_due_usage /
# _financial_ad_explicit_usage moved to financial_core.py.


def _financial_explicit_usage(
    ad_rows: list[Any], receipt_id: str, *, exclude_ad_id: str | None = None
) -> int:
    total = 0
    for row in ad_rows:
        if exclude_ad_id and str(row.get("id") or "") == exclude_ad_id:
            continue
        ad = _financial_row_data(row)
        if str(ad.get("recordType") or "") == "receipt":
            continue
        total += _financial_ad_explicit_usage(ad, receipt_id)
    return total


# _financial_ad_committed moved to financial_core.py.


def _financial_committed_usage(
    ad_rows: list[Any], receipt_id: str, *, exclude_ad_id: str | None = None,
    customer_cash_only: bool = False,
) -> int:
    """Read gross commitments, or the customer's cash share of a paid pot.

    Unpaid/gross capacity includes company funds and must reserve their rows.
    A settled receipt's amountUSD, however, records customer cash only. Company
    rows still fund their ads but must not consume that cash a second time.
    """
    total = 0
    for row in ad_rows:
        if exclude_ad_id and str(row.get("id") or "") == exclude_ad_id:
            continue
        ad = _financial_row_data(row)
        if str(ad.get("recordType") or "") == "receipt":
            continue
        committed = _financial_ad_committed(ad, receipt_id)
        if customer_cash_only:
            committed = max(committed - _financial_ad_company_usage(ad, receipt_id), 0)
        total += committed
    return total


def _financial_usage(
    ad_rows: list[Any], receipt_id: str, *, due: bool = False, exclude_ad_id: str | None = None
) -> int:
    total = 0
    for row in ad_rows:
        if exclude_ad_id and str(row.get("id") or "") == exclude_ad_id:
            continue
        ad = _financial_row_data(row)
        if str(ad.get("recordType") or "") == "receipt":
            continue
        total += (
            _financial_ad_due_usage(ad, receipt_id)
            if due
            else _financial_ad_general_usage(ad, receipt_id)
        )
    return total


def _financial_validate_combined_capacity(
    paid_allocations: list[dict[str, Any]],
    due_allocations: list[dict[str, Any]],
    *,
    locked_receipts: dict[str, Any],
    ad_rows: list[Any],
    current_ad_id: str | None,
) -> None:
    """ONE POT across BOTH pools for THIS ad.

    The per-pool validators each exclude the current ad and check only their own pool's
    request, so an ad drawing $150 paid AND $150 due from the same $200 receipt passed
    both (the same money, promised twice). Sum this ad's TOTAL request per receipt and
    check it against the capacity left by every OTHER ad plus outgoing transfers. Uses the
    unified capacity (_financial_due_total: amountUSD once collected, else the debt) and
    explicit usage (no whole-ad fallback), so it agrees with the client's readers.
    """
    requested: dict[str, int] = {}
    for alloc in list(paid_allocations) + list(due_allocations):
        rid = str(alloc.get("receiptId") or "")
        if rid:
            requested[rid] = requested.get(rid, 0) + _financial_minor(
                alloc.get("amountUSD"), "receipt allocation"
            )
    for rid, amount in requested.items():
        row = locked_receipts.get(rid)
        if not row or bool(row["deleted"]):
            continue  # existence/eligibility already enforced by the per-pool validators
        data = _financial_row_data(row)
        capacity = _financial_due_total(data)
        committed = _financial_committed_usage(
            ad_rows, rid, exclude_ad_id=current_ad_id
        ) + _financial_outgoing(data)
        if current_ad_id:
            # The edited ad's request covers only its paid+due pools; its
            # company-covered rows are server-preserved and invisible in the
            # request, so without this they escape the one-pot check and the
            # covered dollars could be re-promised as fresh customer funding.
            for ad_row in ad_rows:
                if str(ad_row.get("id") or "") == current_ad_id:
                    committed += _financial_ad_company_usage(
                        _financial_row_data(ad_row), rid
                    )
                    break
        if committed + amount > capacity:
            raise HTTPException(
                status_code=409, detail=f"Insufficient balance on receipt {rid}"
            )


def _financial_ad_spend_rate(
    ad: dict[str, Any], receipt: dict[str, Any]
) -> Decimal | None:
    """Resolve the linked debt rate, repairing stale historical ad mirrors; None when none is trusted."""
    def trusted(value: Any) -> Decimal | None:  # never the 1 validate_exchange_rate/_financial_rate invent (_financial_ad_due_usage's rule)
        return rate if (rate := _financial_valid_rate(value)) is not None and rate != 1 else None
    receipt_rate = trusted(receipt.get("exchangeRate"))
    if receipt_rate:
        return receipt_rate
    raw_rate = ad.get("exchangeRate")
    ad_rate = trusted(raw_rate)
    if ad_rate is None and raw_rate is not None and str(raw_rate) != "":
        return None  # its mirror is priced at that rate: a copied 0.001 sentinel made $55 = 0.06 LYD, so 485 LYD paid $444,583
    amount_usd = _financial_minor(ad.get("amountUSD"), "stored ad amount")
    amount_local = _financial_minor(ad.get("amountLocal"), "stored ad local amount")
    if amount_usd > 0 and amount_local > 0:
        def prices(rate: Any) -> bool:  # the mirror is that rate x its dollars, to the cent (how _financial_derive_ad writes it)
            return abs(Decimal(amount_usd) * Decimal(str(rate)) - amount_local) <= 1
        if prices(MIN_EXCHANGE_RATE) or (ad_rate is not None and not prices(ad_rate)):
            return None  # priced at the sentinel, or its rate was set alone (a generic PATCH put 9.7 beside $55 = 0.06 LYD: 533.5 LYD paid $489,041)
        return trusted(Decimal(amount_local) / Decimal(amount_usd))
    return ad_rate


def _financial_delivery_collection_target(
    receipt_id: str,
    receipt: dict[str, Any],
    ad_rows: list[Any],
) -> dict[str, Any]:
    """Return the cash target for one delivery receipt without minting capacity.

    Most receipts carry their promised amount directly. Historical/manual
    Driver flows can instead leave a zero-value D receipt and keep the real
    customer debt on its current linked ads. That derived value is ONLY a
    delivery-completion target; callers must not feed it into
    ``_financial_due_total`` before money is physically collected.
    """

    def _complete_pair(usd_minor: int, local_minor: int) -> tuple[int, int]:
        # Never at the 1 validate_exchange_rate stores for junk: a $50 debt "was" 50 LYD, so 485 LYD paid $485.
        rate = rate if (rate := _financial_valid_rate(receipt.get("exchangeRate"))) != 1 else None
        if usd_minor <= 0 and local_minor > 0 and rate:
            usd_minor = int(
                (Decimal(local_minor) / rate).quantize(
                    Decimal("1"), rounding=ROUND_HALF_UP
                )
            )
        if local_minor <= 0 and usd_minor > 0 and rate:
            local_minor = int(
                (Decimal(usd_minor) * rate).quantize(
                    Decimal("1"), rounding=ROUND_HALF_UP
                )
            )
        return max(usd_minor, 0), max(local_minor, 0)

    debt_usd = _financial_minor(
        receipt.get("debtAmountUSD"), "stored receipt debt"
    )
    debt_local = _financial_minor(
        receipt.get("debtAmountLocal"), "stored receipt local debt"
    )
    if debt_usd > 0 or debt_local > 0:
        debt_usd, debt_local = _complete_pair(debt_usd, debt_local)
        return {
            "usdMinor": debt_usd,
            "localMinor": debt_local,
            "source": "stored_debt",
            "linkedAdIds": [],
        }

    amount_usd_raw = (
        receipt.get("amountUSD")
        if receipt.get("amountUSD") is not None
        else receipt.get("amount")
    )
    amount_local_raw = (
        receipt.get("amountLocal")
        if receipt.get("amountLocal") is not None
        else receipt.get("amountLYD")
    )
    amount_usd = _financial_minor(amount_usd_raw, "stored receipt amount")
    amount_local = _financial_minor(
        amount_local_raw, "stored receipt local amount"
    )
    if amount_usd > 0 or amount_local > 0:
        amount_usd, amount_local = _complete_pair(amount_usd, amount_local)
        return {
            "usdMinor": amount_usd,
            "localMinor": amount_local,
            "source": "receipt_amount",
            "linkedAdIds": [],
        }

    raw_status = str(receipt.get("status") or "").strip().lower()
    normalized_status = re.sub(r"[\s_-]+", "", raw_status)
    if normalized_status in {"canceled", "cancelled", "destroyed"}:
        payment_state = "canceled"
    elif normalized_status == "lost":
        payment_state = "lost"
    elif normalized_status == "paid":
        payment_state = "paid"
    elif normalized_status in {"notpaid", "unpaid", "pending"}:
        # Explicit status is authoritative over stale historical isPaid.
        payment_state = "not_paid"
    elif receipt.get("isPaid") is True:
        payment_state = "paid"
    elif receipt.get("isPaid") is False:
        payment_state = "not_paid"
    else:
        payment_state = "unknown"
    status_detail = (
        receipt.get("statusDetail")
        if isinstance(receipt.get("statusDetail"), dict)
        else {}
    )
    collection = str(status_detail.get("notPaidCollection") or "").strip().lower()
    temp_number = str(receipt.get("tempReceiptNo") or "").strip()
    receipt_type = str(receipt.get("receiptType") or "").strip().upper()
    delivery_status = str(receipt.get("deliveryStatus") or "").strip()
    is_delivery = (
        collection == "delivery"
        or receipt_type == "DELIVERY_TEMP"
        or bool(re.fullmatch(r"D[0-9]+", temp_number))
        or delivery_status not in {"", "Office"}
    )
    if (
        payment_state != "not_paid"
        or not is_delivery
        or not str(receipt.get("customerId") or "")
        or receipt_type == "TRANSFER_IN"
        or delivery_status.lower() in {"canceled", "cancelled"}
    ):
        return {
            "usdMinor": 0,
            "localMinor": 0,
            "source": "none",
            "linkedAdIds": [],
        }

    customer_id = str(receipt.get("customerId") or "")
    total_usd = 0
    total_local = 0
    linked_ids: list[str] = []
    for row in ad_rows:
        if bool(row.get("deleted")):
            continue
        ad = _financial_row_data(row)
        if str(ad.get("recordType") or "") == "receipt":
            continue
        if str(ad.get("customerId") or ad.get("customer") or "") != customer_id:
            continue
        if (
            _financial_ad_payment_status(ad) != "not_paid"
            or str(ad.get("collectionMethod") or "").strip().lower() != "driver"
        ):
            continue
        modern_link = str(ad.get("linkedDeliveryReceiptId") or "")
        current_link = modern_link or str(ad.get("receiptId") or "")
        if current_link != receipt_id:
            continue

        spend_minor = _financial_status_aware_ad_spend(ad)
        paid_raw = ad.get("receiptAllocations")
        if not (isinstance(paid_raw, list) and paid_raw):
            paid_raw = ad.get("mergedPaidAllocations")
        paid_minor = sum(_financial_allocation_map(paid_raw).values())
        unpaid_minor = max(spend_minor - paid_minor, 0)
        if unpaid_minor <= 0:
            continue

        rate = _financial_ad_spend_rate(ad, receipt)
        if rate is None:  # the company-coverage refusal's rule: the office records the rate, nobody guesses it
            raise HTTPException(status_code=409, detail="Linked ad debt has no usable exchange rate; the office must set the receipt's exchange rate first")
        total_usd += unpaid_minor
        total_local += int(
            (Decimal(unpaid_minor) * rate).quantize(
                Decimal("1"), rounding=ROUND_HALF_UP
            )
        )
        linked_ids.append(str(row.get("id") or ""))

    return {
        "usdMinor": total_usd,
        "localMinor": total_local,
        "source": "linked_ads" if linked_ids else "none",
        "linkedAdIds": linked_ids,
    }


def _financial_apply_delivery_completion_truth(
    receipt_id: str,
    old: dict[str, Any],
    merged: dict[str, Any],
    ad_rows: list[Any],
) -> None:
    """Recompute delivery money before persistence (see settlement_truth.py)."""
    _apply_delivery_completion_truth(
        receipt_id,
        old,
        merged,
        ad_rows,
        delivery_collection_target=_financial_delivery_collection_target,
        valid_rate=_financial_valid_rate,
        overpay_abs_local=_DELIVERY_OVERPAY_ABS_LOCAL,
        overpay_ratio=_DELIVERY_OVERPAY_RATIO,
    )


def _merged_customer_detail(row: Any) -> str | None:
    """A merged customer's records live on the kept customer, so "restore" would be the wrong advice."""
    data = json_loads((row or {}).get("data_json") or "{}") or {}
    if isinstance(data, dict) and str(data.get("mergedIntoCustomerId") or "").strip():
        return "This customer was merged into another customer; choose the customer that was kept instead"
    return None


def _refuse_deleted_customer(customer_id: str) -> None:
    """A device three seconds behind may still offer a customer that was just deleted (or merged)."""
    with db_conn() as conn:
        row = conn.execute(text("SELECT deleted, data_json FROM entities WHERE type='customers' AND id=:id LIMIT 1"), {"id": customer_id}).mappings().first()
    if row is not None and bool(row["deleted"]):
        raise HTTPException(status_code=409, detail=_merged_customer_detail(row) or "This customer was deleted; restore the customer first")


def _financial_receipt_ids(ad: dict[str, Any]) -> set[str]:
    ids: set[str] = set()
    for field in ("receiptAllocations", "dueAllocations", "mergedPaidAllocations"):
        if isinstance(ad.get(field), list):
            for entry in ad[field]:
                if isinstance(entry, dict) and entry.get("receiptId"):
                    ids.add(str(entry["receiptId"]))
    for field in ("receiptId", "fundingReceiptId", "linkedDeliveryReceiptId"):
        if ad.get(field):
            ids.add(str(ad[field]))
    for baseline_name in (
        "stopAllocationBaseline",
        "refundAllocationBaseline",
        "refundDueBaseline",
    ):
        baseline = ad.get(baseline_name)
        if isinstance(baseline, list):
            baseline = {"receipt": baseline}
        if isinstance(baseline, dict):
            if baseline_name == "stopAllocationBaseline" and baseline.get(
                "dueLegacyReceiptId"
            ):
                ids.add(str(baseline["dueLegacyReceiptId"]))
            for value in baseline.values():
                if isinstance(value, list):
                    for entry in value:
                        if isinstance(entry, dict) and entry.get("receiptId"):
                            ids.add(str(entry["receiptId"]))
    return {validate_entity_id(value) for value in ids if value}


def _financial_lock_receipts(
    conn: Any, receipt_ids: set[str] | list[str], *, postgres: bool
) -> dict[str, Any]:
    locked: dict[str, Any] = {}
    for receipt_id in sorted(set(receipt_ids)):
        locked[receipt_id] = _clothes_lock_row(
            conn, "receipts", receipt_id, postgres=postgres
        )
    return locked


def _financial_entity_result(conn: Any, collection: str, entity_id: str) -> dict[str, Any]:
    row = _clothes_lock_row(conn, collection, entity_id, postgres=False)
    if not row:
        raise HTTPException(status_code=409, detail="Idempotent operation result is missing")
    return _entity_from_db_row(row)


def _receipt_transfer_atomic(
    actor: dict[str, Any], body: ReceiptTransferRequest
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any], bool]:
    actor_id = validate_entity_id(actor.get("id"))
    if not user_has_permission(actor, "receipts", "transfer"):
        raise HTTPException(status_code=403, detail="Forbidden")
    source_id = validate_entity_id(body.sourceReceiptId)
    target_customer_id = validate_entity_id(body.targetCustomerId)
    target_receipt_id = validate_entity_id(body.targetReceiptId)
    # The new receipt lands on the target customer and the reply names it: the same scope as a receipt typed by hand,
    # and a driver (who does choose the customer here) only its own jobs' customers. Checked before the lock (own connections).
    _refuse_unseen_customer_reference(actor, "receipts", {"customerId": target_customer_id})
    if str(actor.get("role") or "").lower() == "delivery" and not _delivery_customer_is_referenced(target_customer_id, actor_id):
        raise HTTPException(status_code=403, detail="You cannot use a customer you do not have access to")
    idem = sanitize_str(body.idempotencyKey, 120)
    note = sanitize_str(str(body.note or ""), 500)
    request_hash = _financial_request_hash(
        {
            "sourceReceiptId": source_id,
            "targetCustomerId": target_customer_id,
            "targetReceiptId": target_receipt_id,
            "amountMinorUSD": body.amountMinorUSD,
            "expectedSourceLastModified": body.expectedSourceLastModified,
            "note": note,
        }
    )
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_FINANCIAL_LOCK
    with guard:
        with db_conn() as conn:
            _lock_idempotency_key(conn, idem, postgres=postgres, namespace="receiptTransfer")
            prior = _financial_check_marker(
                _financial_get_marker(
                    conn, RECEIPT_TRANSFER_MUTATION_COLLECTION, "receiptTransfer", idem
                ),
                actor_id,
                request_hash,
            )
            if prior:
                source = _financial_entity_result(conn, "receipts", str(prior.get("sourceReceiptId")))
                target = _financial_entity_result(conn, "receipts", str(prior.get("targetReceiptId")))
                return source, target, prior.get("transfer") or {}, True

            source_row = _clothes_lock_row(conn, "receipts", source_id, postgres=postgres)
            if not source_row or bool(source_row["deleted"]):
                raise HTTPException(status_code=404, detail="Source receipt not found")
            if int(source_row["last_modified"]) != int(body.expectedSourceLastModified):
                raise HTTPException(status_code=409, detail="Conflict: source receipt has changed")
            source = _financial_row_data(source_row)
            if not is_within_delivery_scope(actor, source) or not user_has_permission(actor, "receipts", "view", record_creator_id=str(source_row.get("created_by") or source.get("creatorId") or "")):
                raise HTTPException(status_code=403, detail="Forbidden")  # transfer only from a receipt you can see
            assert_financial_period_open("receipts", source, conn=conn)
            source_status = str(source.get("status") or "")
            if source_status in {"Canceled", "Lost", "Destroyed"} or not (
                source_status == "Paid" or source.get("isPaid") is True
            ):
                raise HTTPException(status_code=400, detail="Only a paid receipt can transfer balance")
            source_customer_id = validate_entity_id(source.get("customerId"))
            if source_customer_id == target_customer_id:
                raise HTTPException(status_code=400, detail="Target customer must be different")

            customer_rows: dict[str, Any] = {}
            for customer_id in sorted({source_customer_id, target_customer_id}):
                customer_rows[customer_id] = _clothes_lock_row(
                    conn, "customers", customer_id, postgres=postgres
                )
            if not customer_rows.get(source_customer_id) or bool(customer_rows[source_customer_id]["deleted"]):
                raise HTTPException(status_code=409, detail="Source receipt customer is not active")
            if not customer_rows.get(target_customer_id) or bool(customer_rows[target_customer_id]["deleted"]):
                raise HTTPException(status_code=404, detail="Target customer not found")
            if _clothes_lock_row(conn, "receipts", target_receipt_id, postgres=postgres):
                raise HTTPException(status_code=409, detail="Target receipt ID already exists")

            ad_rows = _financial_active_rows(conn, "ads")
            total = _financial_minor(source.get("amountUSD"), "receipt amount")
            committed = _financial_committed_usage(
                ad_rows, source_id, customer_cash_only=True
            ) + _financial_outgoing(source)
            # Unsettled rowless driver ads (paid receipt whose settlement
            # cascade has not run yet) reserve their gap here too — otherwise
            # a transfer could move out money that belongs to those ads.
            for _row in ad_rows:
                _data = _financial_row_data(_row)
                if str(_data.get("recordType") or "") != "receipt":
                    committed += _financial_rowless_driver_gap(_data, source_id)
            if committed + int(body.amountMinorUSD) > total:
                raise HTTPException(status_code=409, detail="Insufficient available receipt balance")

            try:
                rate = Decimal(str(source.get("exchangeRate")))
            except (InvalidOperation, ValueError, TypeError):
                rate = Decimal(0)
            if not rate.is_finite() or rate <= 0 or rate > Decimal(str(MAX_EXCHANGE_RATE)):
                raise HTTPException(status_code=409, detail="Source receipt has an invalid exchange rate")
            local_minor = int(
                (Decimal(int(body.amountMinorUSD)) * rate).quantize(
                    Decimal("1"), rounding=ROUND_HALF_UP
                )
            )
            now_iso = _iso_utc()
            # Denormalize the destination customer's NAME onto the transfer row
            # that lives inside the source receipt's transfers[] (rendered on the
            # receipt card). The target receipt itself gets customerName via
            # _insert_entity_in_transaction below; this row is written straight
            # into the source and needs its own authoritative stamp. Name only.
            _transfer_to_name = _lookup_customer_display_name(conn, target_customer_id)
            transfer = {
                "id": f"transfer_{hashlib.sha256(idem.encode('utf-8')).hexdigest()[:32]}",
                "toCustomerId": target_customer_id,
                "toReceiptId": target_receipt_id,
                "amountUSD": _financial_usd(body.amountMinorUSD),
                "amountLocal": _financial_usd(local_minor),
                "date": now_iso,
                "note": note,
            }
            if _transfer_to_name:
                transfer["toCustomerName"] = _transfer_to_name
            transfers = list(source.get("transfers") or [])
            transfers.append(transfer)
            source["transfers"] = transfers
            saved_source = _clothes_write_row(conn, source_row, source)
            target_data = {
                "recordType": "receipt",
                "customerId": target_customer_id,
                "amountUSD": _financial_usd(body.amountMinorUSD),
                "exchangeRate": float(rate),
                "amountLocal": _financial_usd(local_minor),
                "status": "Paid",
                "isPaid": True,
                "paymentMethod": "Transfer",
                "receiptType": "TRANSFER_IN",
                "transferFromReceiptId": source_id,
                "transferFromCustomerId": source_customer_id,
                "serialNumber": "",
                "payments": [],
                "phoneNumber": "",
                "collected": False,
                "deliveryStatus": "Office",
                "isReceivedInOffice": True,
                "startDate": now_iso,
                "endDate": now_iso,
                "collectionDate": now_iso,
                "createdAt": now_iso,
                "note": note,
            }
            saved_target = _insert_entity_in_transaction(
                conn, "receipts", target_receipt_id, target_data, actor_id
            )
            _financial_insert_marker(
                conn,
                RECEIPT_TRANSFER_MUTATION_COLLECTION,
                "receiptTransfer",
                idem,
                actor_id,
                request_hash,
                {
                    "sourceReceiptId": source_id,
                    "targetReceiptId": target_receipt_id,
                    "transfer": transfer,
                },
            )
            return saved_source, saved_target, transfer, False


def _financial_collection_payments(raw: Any) -> tuple[list[dict[str, Any]], int]:
    if raw is None:
        return [], 0
    if not isinstance(raw, list) or len(raw) > 100:
        raise HTTPException(status_code=400, detail="collectionPayments must be a list")
    usd_methods = {"USDT", "Bank Transfer (USD)", "Cash (USD)"}
    payments: list[dict[str, Any]] = []
    total_minor = 0
    for index, entry in enumerate(raw):
        if not isinstance(entry, dict):
            raise HTTPException(status_code=400, detail=f"Invalid collectionPayments[{index}]")
        method = sanitize_str(str(entry.get("method") or ""), 80)
        if not method:
            raise HTTPException(status_code=400, detail="Payment method is required")
        try:
            amount = Decimal(str(entry.get("amount", 0)))
            rate1 = Decimal(str(entry.get("rate", 0) or 0))
            rate2 = Decimal(str(entry.get("rate2", 0) or 0))
        except (InvalidOperation, ValueError, TypeError):
            raise HTTPException(status_code=400, detail="Invalid collection payment")
        if (
            not amount.is_finite()
            or not rate1.is_finite()
            or not rate2.is_finite()
            or amount < 0
            or rate1 < 0
            or rate2 < Decimal(str(MIN_EXCHANGE_RATE))  # a microscopic rate makes the USD figure astronomical
            or amount > Decimal(str(MAX_FINANCIAL_AMOUNT))
            or rate1 > Decimal(str(MAX_EXCHANGE_RATE))
            or rate2 > Decimal(str(MAX_EXCHANGE_RATE))
        ):
            raise HTTPException(status_code=400, detail="Invalid collection payment")
        r1 = amount * rate1
        raw_usd = (r1 / rate2) if method in usd_methods else (amount / rate2)
        row_minor = int((raw_usd * 100).quantize(Decimal("1"), rounding=ROUND_CEILING))
        total_minor += row_minor
        payments.append(
            {
                "method": method,
                "amount": float(amount),
                "rate": float(rate1),
                "rate2": float(rate2),
                "collectionType": sanitize_str(str(entry.get("collectionType") or ""), 40),
                "deliveryPersonId": (
                    validate_entity_id(entry.get("deliveryPersonId"))
                    if entry.get("deliveryPersonId")
                    else ""
                ),
            }
        )
    # Preserve the application's historical customer-favouring one-cent total
    # adjustment, but do it with integers (no floating point residue).
    if total_minor % 100:
        total_minor += 1
    if total_minor > 1_000_000_000:
        raise HTTPException(status_code=400, detail="Collection payment total is too large")
    return payments, total_minor


def _financial_topups(raw: Any) -> tuple[list[dict[str, Any]], int]:
    if not isinstance(raw, list) or len(raw) > 200:
        raise HTTPException(status_code=400, detail="topUps must be a list")
    result: list[dict[str, Any]] = []
    total = 0
    total_days = 0
    for index, entry in enumerate(raw):
        if not isinstance(entry, dict):
            raise HTTPException(status_code=400, detail=f"Invalid topUps[{index}]")
        amount = _financial_minor(entry.get("amount"), f"topUps[{index}].amount")
        try:
            days = int(entry.get("extendDays", 0) or 0)
        except (TypeError, ValueError, OverflowError):
            raise HTTPException(status_code=400, detail="Invalid top-up extension")
        total_days += days
        if days < 0 or days > 36500 or total_days > 36500:  # the total too: 80 x 36,500 days overflowed the end date (500)
            raise HTTPException(status_code=400, detail="Invalid top-up extension")
        if amount == 0 and days == 0:
            raise HTTPException(status_code=400, detail="A top-up must add money or time")
        row = sanitize_json(entry) or {}
        row["amount"] = _financial_usd(amount)
        row["extendDays"] = days
        result.append(row)
        total += amount
    return result, total


def _financial_validate_paid_receipts(
    receipt_allocations: list[dict[str, Any]],
    *,
    customer_id: str,
    locked_receipts: dict[str, Any],
    ad_rows: list[Any],
    current_ad_id: str | None,
) -> None:
    for allocation in receipt_allocations:
        receipt_id = str(allocation["receiptId"])
        row = locked_receipts.get(receipt_id)
        if not row or bool(row["deleted"]):
            raise HTTPException(status_code=404, detail=f"Funding receipt not found: {receipt_id}")
        data = _financial_row_data(row)
        status = str(data.get("status") or "")
        if status in {"Canceled", "Lost", "Destroyed"} or not (
            status == "Paid" or data.get("isPaid") is True
        ):
            raise HTTPException(status_code=400, detail="Ad funding requires paid receipts")
        if str(data.get("customerId") or "") != customer_id:
            raise HTTPException(status_code=400, detail="Funding receipt belongs to another customer")
        total = _financial_minor(data.get("amountUSD"), "receipt amount")
        committed = _financial_committed_usage(
            ad_rows, receipt_id, exclude_ad_id=current_ad_id, customer_cash_only=True
        ) + _financial_outgoing(data)
        requested = _financial_minor(allocation.get("amountUSD"), "receipt allocation")
        if committed + requested > total:
            raise HTTPException(status_code=409, detail=f"Insufficient balance on receipt {receipt_id}")


def _financial_validate_due_receipt(
    due_allocations: list[dict[str, Any]],
    *,
    linked_receipt_id: str,
    customer_id: str,
    locked_receipts: dict[str, Any],
    ad_rows: list[Any],
    current_ad_id: str | None,
    require_pending: bool = True,
) -> None:
    if any(str(row.get("receiptId") or "") != linked_receipt_id for row in due_allocations):
        raise HTTPException(status_code=400, detail="Due funding must use the linked delivery receipt")
    row = locked_receipts.get(linked_receipt_id)
    if not row or bool(row["deleted"]):
        raise HTTPException(status_code=404, detail="Linked delivery receipt not found")
    data = _financial_row_data(row)
    if str(data.get("customerId") or "") != customer_id:
        raise HTTPException(status_code=400, detail="Linked delivery receipt belongs to another customer")
    temp_number = str(data.get("tempReceiptNo") or "")
    delivery_status = str(data.get("deliveryStatus") or "")
    if require_pending and (
        not (temp_number.startswith("D") and temp_number[1:].isdigit())
        or delivery_status in {"Delivered", "Office", "Canceled"}
        or str(data.get("status") or "") in {"Canceled", "Lost", "Destroyed"}
        or not str(data.get("deliveryPersonId") or "").strip()
    ):
        raise HTTPException(status_code=400, detail="Linked receipt is not a pending assigned delivery receipt")
    requested = sum(
        _financial_minor(entry.get("amountUSD"), "due allocation") for entry in due_allocations
    )
    # ONE POT: count every EXPLICIT commitment against this receipt, from EITHER pool.
    # Counting only due rows meant that once a delivery receipt was collected, ads funded
    # from its PAID balance were invisible here — so the same money could be handed out
    # again as due credit. Transfers out leave the receipt too, so they are committed money.
    #
    # Deliberately NOT _financial_ad_general_usage: that has a whole-ad fallback for
    # pre-allocation records which charges an ad's ENTIRE spend against any receipt it
    # merely REFERENCES. A driver-collected ad references its delivery receipt but is
    # funded by the customer's cash, not by the receipt's credit — charging it here would
    # 409 the customer's next legitimate ad against credit they really hold.
    committed = _financial_explicit_usage(
        ad_rows, linked_receipt_id, exclude_ad_id=current_ad_id
    ) + _financial_outgoing(data)
    if committed + requested > _financial_due_total(data):
        raise HTTPException(status_code=409, detail="Insufficient delivery due credit")


def _financial_validate_shop_due_receipt(
    due_allocations: list[dict[str, Any]],
    *,
    linked_receipt_id: str,
    customer_id: str,
    locked_receipts: dict[str, Any],
    ad_rows: list[Any],
    current_ad_id: str | None,
    require_unpaid: bool = True,
) -> None:
    """Validate one unpaid office receipt used as an In Shop ad budget."""
    if len(due_allocations) != 1 or str(due_allocations[0].get("receiptId") or "") != linked_receipt_id:
        raise HTTPException(status_code=400, detail="In Shop debt must use one linked unpaid receipt")
    row = locked_receipts.get(linked_receipt_id)
    if not row or bool(row["deleted"]):
        raise HTTPException(status_code=404, detail="Linked In Shop receipt not found")
    data = _financial_row_data(row)
    if str(data.get("customerId") or "") != customer_id:
        raise HTTPException(status_code=400, detail="Linked In Shop receipt belongs to another customer")

    status = str(data.get("status") or "")
    status_detail = data.get("statusDetail") if isinstance(data.get("statusDetail"), dict) else {}
    not_paid_collection = str(status_detail.get("notPaidCollection") or "").strip().lower()
    temp_number = str(data.get("tempReceiptNo") or "").strip()
    receipt_type = str(data.get("receiptType") or "").strip().upper()
    delivery_status = str(data.get("deliveryStatus") or "").strip()
    is_delivery_receipt = (
        (temp_number.startswith("D") and temp_number[1:].isdigit())
        or receipt_type == "DELIVERY_TEMP"
        or not_paid_collection == "delivery"
        or delivery_status not in {"", "Office"}
    )
    if (
        status in {"Canceled", "Lost", "Destroyed"}
        or receipt_type == "TRANSFER_IN"
        or is_delivery_receipt
        or not_paid_collection not in {"", "office", "in_shop", "shop"}
    ):
        raise HTTPException(status_code=400, detail="Linked receipt is not an In Shop receipt")
    if require_unpaid and (status != "Not Paid" or data.get("isPaid") is True):
        raise HTTPException(status_code=400, detail="In Shop ad requires an unpaid receipt")

    requested = sum(
        _financial_minor(entry.get("amountUSD"), "shop due allocation")
        for entry in due_allocations
    )
    committed = _financial_explicit_usage(
        ad_rows, linked_receipt_id, exclude_ad_id=current_ad_id
    ) + _financial_outgoing(data)
    if committed + requested > _financial_due_total(data):
        raise HTTPException(status_code=409, detail="Insufficient In Shop receipt balance")


def _financial_shop_coverage_link(ad: dict[str, Any]) -> str:
    """The receipt a Not Paid In Shop ad stays linked to after the company covered its due rows there, else "".

    Coverage moves the due rows into companyFundingAllocations and keeps receiptId, so a stop below the
    company share can tie the returned cents back to that receipt (restore_released_due_baselines). An edit
    refused the ad's paid rows over it, and an edit or a relink of another row cleared the link (409 later)."""
    if _financial_ad_payment_status(ad) != "not_paid" or str(ad.get("collectionMethod") or "") != "in_shop":
        return ""
    link = _financial_shop_debt_link(ad)
    return link if _financial_ad_company_usage(ad, link) > 0 else ""


def _financial_derive_ad(
    actor: dict[str, Any],
    requested: dict[str, Any],
    existing: dict[str, Any] | None,
    *,
    locked_receipts: dict[str, Any],
    ad_rows: list[Any],
    current_ad_id: str | None,
) -> dict[str, Any]:
    """Merge ordinary ad edits, then replace every funding mirror."""
    base = dict(existing or {})
    clean = sanitize_json(requested or {}) or {}
    protect_company_coverage_fields("ads", clean, existing)
    # ``driverBudgetUSD`` is a request-only source value for a Not Paid +
    # Driver ad. Unlike a paid receipt allocation, this budget may be only
    # partially funded (or completely unfunded) and therefore represents real
    # customer debt. Keep accepting the established allocation-derived shape
    # for older clients, but never persist this transient request field.
    driver_budget_supplied = "driverBudgetUSD" in clean
    driver_budget_raw = clean.pop("driverBudgetUSD", None)
    for key in (
        "id",
        "_created",
        "_lastModified",
        "_deleted",
        "createdAt",
        "createdBy",
        "creatorId",
        "amountUSD",
        "amountLocal",
        "initialAmountUSD",
        "spentUSD",
        "stoppedAt",
        "stopAllocationBaseline",
        "refundAllocationBaseline",
        "refundDueBaseline",
        "refundDueLegacyLYD",
        "refundBaselinePaymentStatus",
        "preRefundStatus",
        "preRefundSpentUSD",
        "remainingCustomerInformed",
        "remainingCustomerInformedAt",
        "remainingCustomerInformedBy",
        "receiptIds",
        "fundingReceiptId",
        "dueAmountToUseUSD",
        "dueAmountToUseLYD",
        "hasMergedPaidFunds",
        "isPaid",
        "customerName",  # stamped from the locked customer row in _ad_mutation_atomic
    ):
        clean.pop(key, None)
    # Only /stop changes into or out of Stopped. Ordinary edit payloads often
    # echo the current status, which is harmless and kept stable here.
    requested_status = str(clean.pop("status", "") or "")
    old_status = str((existing or {}).get("status") or "")
    if existing and requested_status and requested_status != old_status:
        raise HTTPException(status_code=405, detail="Ad status changes require their dedicated workflow")
    base.update(clean)
    base.pop("driverBudgetUSD", None)
    base["status"] = old_status or "Active"
    base["recordType"] = "ad"
    # Creation records the authenticated actor. For an existing row, preserve
    # only historical ownership evidence already stored on the record. Never
    # turn the first person who edits a creatorless legacy ad into its creator.
    if existing is None:
        base["creatorId"] = str(actor.get("id") or "")
    else:
        historical_creator = str(
            existing.get("createdBy") or existing.get("creatorId") or ""
        ).strip()
        if historical_creator:
            base["creatorId"] = historical_creator
        else:
            base.pop("creatorId", None)

    customer_id = validate_entity_id(base.get("customerId"))
    payment_status = _financial_ad_payment_status(base)
    collection_method = str(base.get("collectionMethod") or "")
    paid_request = base.get("receiptAllocations")
    due_request = base.get("dueAllocations")
    merged_request = base.get("mergedPaidAllocations")
    linked_id = str(base.get("linkedDeliveryReceiptId") or "")

    paid_allocations: list[dict[str, Any]] = []
    due_allocations: list[dict[str, Any]] = []
    payments: list[dict[str, Any]] = []
    amount_minor = 0
    company_minor = company_pool_total_minor(base)
    if payment_status == "paid":
        if any(
            _financial_allocations(value, name)
            for name, value in (
                (
                    "dueAllocations",
                    clean.get("dueAllocations")
                    if "dueAllocations" in clean
                    else None,
                ),
                (
                    "mergedPaidAllocations",
                    clean.get("mergedPaidAllocations")
                    if "mergedPaidAllocations" in clean
                    else None,
                ),
            )
        ):
            # A Paid ad cannot quietly carry an unpaid promise.  Without this
            # guard a forged/stale client could label the whole ad Paid while
            # the server silently discarded its due rows and erased the debt.
            raise HTTPException(
                status_code=400,
                detail="Paid ads cannot use unpaid receipt funding",
            )
        paid_allocations = _financial_allocations(
            paid_request, "receiptAllocations", allow_empty=company_minor > 0
        )
        _financial_validate_paid_receipts(
            paid_allocations,
            customer_id=customer_id,
            locked_receipts=locked_receipts,
            ad_rows=ad_rows,
            current_ad_id=current_ad_id,
        )
        amount_minor = sum(
            _financial_minor(row["amountUSD"], "receipt allocation")
            for row in paid_allocations
        )
        # Converting any existing unpaid debt to Paid must settle the original
        # ad amount exactly. Otherwise a partial receipt allocation could shrink
        # the saved ad and silently erase the customer's remaining debt.
        existing_was_unpaid_debt = bool(existing) and (
            _financial_ad_payment_status(existing) == "not_paid"
        )
        if existing_was_unpaid_debt:
            original_budget_minor = _financial_minor(
                existing.get("amountUSD"), "existing unpaid ad budget"
            )
            # Company-covered dollars were already provided by the business —
            # demanding them again here would recover the same money from the
            # customer a second time. The customer settles only their share.
            company_covered_minor = sum(
                _financial_allocation_map(
                    existing.get("companyFundingAllocations")
                ).values()
            ) + _financial_ad_direct_coverage(existing)
            required_minor = max(original_budget_minor - company_covered_minor, 0)
            # Old production rows could be saved with a zero amount because the
            # UI had no independent budget field. Do not trap those rows: their
            # first Paid conversion is also their repair path.
            if original_budget_minor > 0 and amount_minor != required_minor:
                raise HTTPException(
                    status_code=400,
                    detail="Paid receipt funding must exactly settle the customer's share of the unpaid ad amount",
                )
        # Allocations name the customer share; company funding remains part
        # of the ad's budget even after settlement or an unrelated edit.
        amount_minor += company_minor
        linked_id = ""
        collection_method = ""
    elif payment_status == "not_paid" and collection_method == "driver":
        linked_id = validate_entity_id(linked_id or base.get("receiptId"))
        merged_allocations = _financial_allocations(
            merged_request if merged_request is not None else paid_request,
            "mergedPaidAllocations",
        )
        if paid_request is not None:
            supplied_paid = _financial_allocations(paid_request, "receiptAllocations")
            if merged_request is not None and supplied_paid != merged_allocations:
                raise HTTPException(status_code=400, detail="Merged paid allocation mirrors disagree")
        paid_allocations = merged_allocations
        due_allocations = _financial_allocations(due_request, "dueAllocations")
        _financial_validate_paid_receipts(
            paid_allocations,
            customer_id=customer_id,
            locked_receipts=locked_receipts,
            ad_rows=ad_rows,
            current_ad_id=current_ad_id,
        )
        _financial_validate_due_receipt(
            due_allocations,
            linked_receipt_id=linked_id,
            customer_id=customer_id,
            locked_receipts=locked_receipts,
            ad_rows=ad_rows,
            current_ad_id=current_ad_id,
        )
        # The delivery receipt defines the customer's debt currency. Never
        # trust a stale/default rate supplied by the client for a linked Driver
        # ad; the common calculation below will recompute amountLocal from this
        # authoritative rate.
        linked_row = locked_receipts.get(linked_id)
        linked_data = _financial_row_data(linked_row) if linked_row else {}
        base["exchangeRate"] = (
            linked_data.get("exchangeRate") or base.get("exchangeRate")
        )
        # Both pools can point at the same receipt here (merged paid + linked due);
        # cap the ad's TOTAL draw per receipt so it cannot spend the same money twice.
        _financial_validate_combined_capacity(
            paid_allocations,
            due_allocations,
            locked_receipts=locked_receipts,
            ad_rows=ad_rows,
            current_ad_id=current_ad_id,
        )
        allocated_minor = sum(
            _financial_minor(row["amountUSD"], "ad allocation")
            for row in [*paid_allocations, *due_allocations]
        )
        if driver_budget_supplied:
            amount_minor = _financial_minor(
                driver_budget_raw, "driverBudgetUSD", allow_zero=False
            )
        elif existing and (
            _financial_ad_payment_status(existing) == "not_paid"
            and str(existing.get("collectionMethod") or "") == "driver"
        ):
            # An unrelated edit from an older client may omit the new transient
            # input. Preserve the already-saved independent budget instead of
            # collapsing it back to the allocation total. A legacy broken $0
            # row is repaired from its funding, company money included.
            existing_budget_minor = _financial_minor(
                existing.get("amountUSD"), "existing driver ad budget"
            )
            amount_minor = (
                existing_budget_minor if existing_budget_minor > 0 else allocated_minor + company_minor
            )
        else:
            # Backward compatibility for allocation-only requests made by
            # clients predating driverBudgetUSD: the budget is the funding.
            amount_minor = allocated_minor + company_minor
        if amount_minor <= 0:
            raise HTTPException(
                status_code=400,
                detail="driverBudgetUSD must be greater than zero",
            )
        # Company money on the ad funds this budget too (else a covered ad's delivery could not settle: 409).
        # A budget lowered under it keeps its own refusal; one already under it takes no customer rows.
        assert_budget_keeps_company_funds(existing, amount_minor, company_minor)
        if allocated_minor > max(amount_minor - company_minor, 0):
            raise HTTPException(
                status_code=400,
                detail="Driver ad allocations cannot exceed the ad budget",
            )
        base["deliveryPersonId"] = ""
        base["deliveryStatus"] = "Office"
    elif payment_status == "not_paid" and collection_method == "in_shop" and due_request:
        # A receipt created as Not Paid + In Shop is a promise to pay, not cash.
        # Reserve the unpaid portion through dueAllocations, while allowing
        # already-paid receipt credit to cover the first part of the budget.
        # Example: $4.63 paid + $0.37 due = a $5.00 ad whose remaining debt is
        # still $0.37.  Keep mergedPaidAllocations reserved for the historical
        # Driver mirror; In Shop paid rows live only in receiptAllocations.
        if _financial_allocations(merged_request, "mergedPaidAllocations"):
            raise HTTPException(
                status_code=400,
                detail="In Shop paid funding must use receiptAllocations",
            )
        paid_allocations = _financial_allocations(
            paid_request, "receiptAllocations"
        )
        due_allocations = _financial_allocations(
            due_request, "dueAllocations", allow_empty=False
        )
        linked_id = validate_entity_id(base.get("receiptId") or due_allocations[0]["receiptId"])
        _financial_validate_paid_receipts(
            paid_allocations,
            customer_id=customer_id,
            locked_receipts=locked_receipts,
            ad_rows=ad_rows,
            current_ad_id=current_ad_id,
        )
        _financial_validate_shop_due_receipt(
            due_allocations,
            linked_receipt_id=linked_id,
            customer_id=customer_id,
            locked_receipts=locked_receipts,
            ad_rows=ad_rows,
            current_ad_id=current_ad_id,
        )
        _financial_validate_combined_capacity(
            paid_allocations,
            due_allocations,
            locked_receipts=locked_receipts,
            ad_rows=ad_rows,
            current_ad_id=current_ad_id,
        )
        amount_minor = sum(
            _financial_minor(row["amountUSD"], "shop receipt allocation")
            for row in [*paid_allocations, *due_allocations]
        ) + company_minor
        linked_row = locked_receipts.get(linked_id)
        linked_data = _financial_row_data(linked_row) if linked_row else {}
        base["exchangeRate"] = linked_data.get("exchangeRate") or base.get("exchangeRate")
        base["deliveryPersonId"] = ""
        base["deliveryStatus"] = "Office"
        payments = []
    elif (
        payment_status == "not_paid"
        and collection_method == "in_shop"
        and existing
        and _financial_ad_payment_status(existing) == "not_paid"
        and str(existing.get("collectionMethod") or "") == "in_shop"
        and not _financial_allocations(existing.get("dueAllocations"), "stored dueAllocations")
        and (not _financial_shop_debt_link(existing)  # "" too for a receiptId an older edit stamped with its own paid row
             or _financial_shop_coverage_link(existing))  # or the receipt whose due rows the company covered in full
    ):
        # Canceling/loss of the linked unpaid receipt releases its due row but
        # deliberately keeps the original ad debt.  A later ordinary edit must
        # preserve both that debt and any already-paid receipt portion rather
        # than rejecting the record or shrinking its amount to the paid rows.
        if _financial_allocations(merged_request, "mergedPaidAllocations"):
            raise HTTPException(
                status_code=400,
                detail="In Shop paid funding must use receiptAllocations",
            )
        paid_allocations = _financial_allocations(
            paid_request, "receiptAllocations"
        )
        _financial_validate_paid_receipts(
            paid_allocations,
            customer_id=customer_id,
            locked_receipts=locked_receipts,
            ad_rows=ad_rows,
            current_ad_id=current_ad_id,
        )
        amount_minor = _financial_minor(existing.get("amountUSD"), "existing In Shop ad amount")
        if "collectionPayments" in clean:  # a manual ad lands here too: its Financial Details set the budget, as at creation
            payments, rows_minor = _financial_price_sent_rows(clean.get("collectionPayments"), existing, _financial_collection_payments)
            if rows_minor and not _financial_rows_echo_budget(payments, rows_minor, amount_minor, existing, _financial_collection_payments):
                amount_minor = rows_minor  # rows that only echo the budget (the form's round-trip row) keep it to the cent
            payments = payments if rows_minor else []
        else:  # an edit that leaves the rows out keeps them, and the budget (a legacy row the pricing refuses goes, as before)
            payments = _financial_kept_rows(existing, _financial_collection_payments)
        paid_minor = sum(
            _financial_minor(row["amountUSD"], "shop receipt allocation")
            for row in paid_allocations
        )
        if paid_minor > max(amount_minor - company_minor, 0):  # company money funds the kept debt too, as for Driver ads
            raise HTTPException(
                status_code=400,
                detail="In Shop paid funding cannot exceed the ad amount",
            )
        # Its company rows still sit on the covered receipt: keep that link unless this request clears it (to delete that
        # receipt) or moves the ad to another customer (a low stop then put the returned cents on the old customer's receipt).
        linked_id = _financial_shop_coverage_link(existing) if all(str(base.get(key) or "") == str(existing.get(key) or "") for key in ("receiptId", "customerId")) else ""
        base["deliveryPersonId"] = ""
        base["deliveryStatus"] = "Office"
    else:
        if any(
            _financial_allocations(value, name)
            for name, value in (
                ("receiptAllocations", paid_request),
                ("dueAllocations", due_request),
                ("mergedPaidAllocations", merged_request),
            )
        ):
            raise HTTPException(status_code=400, detail="This unpaid ad cannot use receipt funding")
        payments, amount_minor = _financial_collection_payments(base.get("collectionPayments"))
        # Canceling or losing a linked In Shop receipt releases its due row,
        # but the ad is still real customer debt. A later ordinary edit may
        # legitimately carry no manual collection rows; never collapse that
        # saved debt to zero merely because its former receipt link is gone.
        if (
            amount_minor == 0
            and existing
            and _financial_ad_payment_status(existing) == "not_paid"
            and str(existing.get("collectionMethod") or "") == "in_shop"
        ):
            existing_amount_minor = _financial_minor(
                existing.get("amountUSD"), "existing In Shop ad amount"
            )
            if existing_amount_minor > 0:
                amount_minor = existing_amount_minor
        linked_id = ""

    assert_budget_keeps_company_funds(existing, amount_minor, company_minor)
    rate = _financial_rate(base.get("exchangeRate"))
    local_minor = int(
        (Decimal(amount_minor) * rate).quantize(Decimal("1"), rounding=ROUND_HALF_UP)
    )
    paid_ids = [str(row["receiptId"]) for row in paid_allocations]
    due_minor = sum(
        _financial_minor(row["amountUSD"], "due allocation") for row in due_allocations
    )
    base.update(
        {
            "customerId": customer_id,
            "paymentStatus": payment_status,
            "collectionMethod": collection_method,
            "collectionPayments": [] if payment_status == "paid" else payments,
            "paymentMethod": "" if payment_status == "paid" else (payments[0]["method"] if payments else ""),
            "exchangeRate": float(rate),
            "amountUSD": _financial_usd(amount_minor),
            "amountLocal": _financial_usd(local_minor),
            "receiptAllocations": paid_allocations,
            "mergedPaidAllocations": paid_allocations
            if payment_status == "not_paid" and collection_method == "driver"
            else [],
            "dueAllocations": due_allocations,
            "receiptIds": paid_ids,
            "fundingReceiptId": paid_ids[0] if paid_ids else "",
            "linkedDeliveryReceiptId": linked_id
            if payment_status == "not_paid" and collection_method == "driver"
            else "",
            "receiptId": linked_id if linked_id else (paid_ids[0] if paid_ids and payment_status == "paid" else ""),  # a Not Paid ad's paid row is no debt link
            "dueAmountToUseUSD": _financial_usd(due_minor),
            "hasMergedPaidFunds": bool(paid_allocations)
            if payment_status == "not_paid" and collection_method == "driver"
            else False,
            "isPaid": payment_status == "paid",
        }
    )
    topups = base.get("topUps") if isinstance(base.get("topUps"), list) else []
    topup_minor = sum(_financial_minor(row.get("amount"), "top-up") for row in topups if isinstance(row, dict))
    base["initialAmountUSD"] = _financial_usd(max(amount_minor - topup_minor, 0))
    base_end = _financial_topup_base_end(base)  # initialEndDate follows an edited end date the same way
    if base_end:
        base["initialEndDate"] = base_end
    return base


def _financial_apply_refund(
    actor: dict[str, Any], requested: dict[str, Any], existing: dict[str, Any]
) -> dict[str, Any]:
    result = dict(existing)
    payment_status = _financial_ad_payment_status(result)
    result["paymentStatus"] = payment_status
    result["isPaid"] = payment_status == "paid"
    refund_type = str(requested.get("refundType") or "None")
    if refund_type not in {"None", "Full", "Partial"}:
        raise HTTPException(status_code=400, detail="Invalid refundType")
    ad_amount = _financial_minor(existing.get("amountUSD"), "ad amount")
    existing_refund_type = str(existing.get("refundType") or "None")
    existing_refund_active = existing_refund_type in {"Full", "Partial"}
    # A refund is an absolute amount against the PRE-refund spend, just like
    # its allocation baselines. Reusing remaining spentUSD on each save
    # subtracted the same refund twice (and a Full re-save restored funding).
    effective_minor = _financial_ad_effective_amount(existing)
    if existing_refund_active:
        if existing.get("preRefundSpentUSD") is not None:
            effective_minor = _financial_minor(existing["preRefundSpentUSD"], "pre-refund spend")
        else:
            # Compatibility for unstopped ads and legacy refunds without a
            # spend stamp: remaining spend + the stored absolute refund.
            effective_minor += _financial_minor(existing.get("refundAmount"), "stored refund")
    effective_minor = min(ad_amount, effective_minor)
    refund_amount = 0 if refund_type == "None" else _financial_minor(
        requested.get("refundAmount"), "refundAmount"
    )
    if refund_type == "Full":
        refund_amount = effective_minor
    if refund_amount > effective_minor:
        raise HTTPException(status_code=400, detail="Refund exceeds the ad's unrefunded amount")
    if refund_type != "None":  # refunded company money goes back to the company (booked by the caller)
        result = return_company_money(result, effective_minor - refund_amount)

    current_paid = _financial_allocations(existing.get("receiptAllocations"), "receiptAllocations")
    current_due = _financial_allocations(existing.get("dueAllocations"), "dueAllocations")
    # Refund baselines are authoritative only while the row is actually in an
    # active refund lifecycle.  Old/corrupt rows can contain stale or forged
    # baseline metadata beside refundType=None; trusting it on an "undo" would
    # replace the current allocations with stale/empty rows and free committed
    # receipt money for a second spend.
    stored_paid_baseline = (
        existing.get("refundAllocationBaseline") if existing_refund_active else None
    )
    stored_due_baseline = (
        existing.get("refundDueBaseline") if existing_refund_active else None
    )
    if not existing_refund_active:
        result.pop("refundBaselinePaymentStatus", None)
        result.pop("preRefundStatus", None)
        result.pop("preRefundSpentUSD", None)
    paid_baseline = _financial_allocations(
        stored_paid_baseline if isinstance(stored_paid_baseline, list) else current_paid,
        "refundAllocationBaseline",
    )
    due_baseline = _financial_allocations(
        stored_due_baseline if isinstance(stored_due_baseline, list) else current_due,
        "refundDueBaseline",
    )
    # An ad from before the allocation arrays holds its due usage in the dueAmountToUse*
    # mirror with no row, so the baseline above comes back EMPTY and the refund released
    # nothing — the delivery credit stayed locked forever. That is bug #51 on the server,
    # for exactly the records the fix is meant to serve. Stand the mirror up as the
    # allocation it represents so the refund has something to give back.
    if not isinstance(stored_due_baseline, list) and not due_baseline:
        linked_due_id = _financial_legacy_due_receipt_id(existing)
        legacy_due_minor = 0
        if linked_due_id:
            legacy_due_minor = _financial_minor(
                existing.get("dueAmountToUseUSD"), "stored due allocation"
            )
            if legacy_due_minor == 0 and existing.get("dueAmountToUseLYD"):
                # The due reader's rule: only a trusted ad rate prices the LYD half. Dividing
                # by the missing->1 / 0.001 fallbacks minted 50 LYD as a $50 due row.
                legacy_due_minor = _financial_legacy_lyd_due_minor(existing)
        if legacy_due_minor > 0:
            due_baseline = _financial_allocations(
                [{"receiptId": linked_due_id, "amountUSD": _financial_usd(legacy_due_minor)}],
                "refundDueBaseline",
            )
    if refund_type == "None":
        result["receiptAllocations"] = paid_baseline
        result["dueAllocations"] = due_baseline
        result["refundAllocationBaseline"] = None
        result["refundDueBaseline"] = None
        result["refundType"] = "None"
        result["refundAmount"] = 0
        result.pop("refundStatus", None)
        # Undo restores the spend the ad carried before the refund. Popping it
        # unconditionally made a stopped ad return to "Stopped" with NO spend,
        # so its spend read as the full budget and FIFO consumed dollar lots
        # for money that was never spent. Only trust the stamp inside an
        # active refund lifecycle, exactly like preRefundStatus.
        restored_spend = existing.get("preRefundSpentUSD") if existing_refund_active else None
        if restored_spend is not None:
            result["spentUSD"] = restored_spend
        elif existing_refund_active:
            result.pop("spentUSD", None)
        result.pop("preRefundSpentUSD", None)
        # Undo returns to the status that existed before the refund. Legacy
        # rows did not save it, so Active is the conservative usable default.
        result["status"] = str(
            existing.get("preRefundStatus")
            if existing_refund_active and existing.get("preRefundStatus")
            else existing.get("status") or "Active"
        )
        result.pop("preRefundStatus", None)
        if (
            existing_refund_active
            and str(existing.get("refundBaselinePaymentStatus") or "") == "paid"
        ):
            payment_status = "paid"
            result["paymentStatus"] = "paid"
            result["isPaid"] = True
            result["collectionMethod"] = ""
            result["collectionPayments"] = []
            result["paymentMethod"] = ""
            result["linkedDeliveryReceiptId"] = ""
        result.pop("refundBaselinePaymentStatus", None)
    else:
        is_mixed_shop_debt = (
            payment_status == "not_paid"
            and str(result.get("collectionMethod") or "") == "in_shop"
            and bool(paid_baseline)
            and bool(due_baseline)
        )
        if is_mixed_shop_debt:
            # Return the still-unpaid promise before returning money the
            # customer already paid.  For $4.63 paid + $0.37 due, a $0.50
            # refund must release all $0.37 debt and only $0.13 paid credit.
            reduced_due, remaining = _financial_reduce_allocations(
                due_baseline, refund_amount
            )
            reduced_paid, _ = _financial_reduce_allocations(
                paid_baseline, remaining
            )
        else:
            reduced_paid, remaining = _financial_reduce_allocations(
                paid_baseline, refund_amount
            )
            reduced_due, _ = _financial_reduce_allocations(
                due_baseline, remaining
            )
        result["receiptAllocations"] = reduced_paid
        result["dueAllocations"] = reduced_due
        result["refundAllocationBaseline"] = paid_baseline
        result["refundDueBaseline"] = due_baseline
        result["refundType"] = refund_type
        result["refundAmount"] = _financial_usd(refund_amount)
        result["refundStatus"] = sanitize_str(str(requested.get("refundStatus") or "Pending"), 40)
        result["preRefundStatus"] = str(
            existing.get("preRefundStatus")
            if existing_refund_active and existing.get("preRefundStatus")
            else existing.get("status") or "Active"
        )
        result["status"] = "Canceled"
        result["canceledBy"] = str(actor.get("id") or "")
        # Remember the spend the ad carried BEFORE the refund, so undo can put
        # it back. Without this, undoing a refund on a stopped ad dropped
        # spentUSD entirely and its spend jumped to the full budget.
        if not existing_refund_active and existing.get("spentUSD") is not None:
            result["preRefundSpentUSD"] = existing.get("spentUSD")
        result["spentUSD"] = _financial_usd(max(effective_minor - refund_amount, 0))
    paid = _financial_allocations(result.get("receiptAllocations"), "receiptAllocations")
    due = _financial_allocations(result.get("dueAllocations"), "dueAllocations")
    result["receiptAllocations"] = paid
    result["dueAllocations"] = due
    if payment_status == "not_paid" and str(result.get("collectionMethod") or "") == "driver":
        result["mergedPaidAllocations"] = paid
    result["receiptIds"] = [row["receiptId"] for row in paid]
    result["fundingReceiptId"] = paid[0]["receiptId"] if paid else ""
    if payment_status == "paid":
        result["receiptId"] = paid[0]["receiptId"] if paid else ""
    result["dueAmountToUseUSD"] = _financial_usd(
        sum(_financial_minor(row["amountUSD"], "due allocation") for row in due)
    )
    # The usage readers fall back to the LYD half whenever the USD half is zero, so a stale
    # value would re-lock the very credit this refund is returning. Clearing it is safe ONLY
    # because the baseline above already folded it into a real allocation row — never zero
    # this without folding first, or an ad's true due usage is erased and the receipt reads
    # as free while the ad still holds it. A mirror no trusted rate can price was NOT folded:
    # only a refund of everything clears it, stashing the figure so an undo puts it back.
    result.pop("refundDueLegacyLYD", None)
    result.update(_financial_refund_lyd_fields(
        existing, folded=bool(due_baseline), refund_active=existing_refund_active,
        releases_all=refund_type != "None" and refund_amount == effective_minor,
    ))
    result["hasMergedPaidFunds"] = bool(paid) and payment_status == "not_paid"
    funded_minor = (
        sum(_financial_minor(row["amountUSD"], "allocation") for row in paid + due)
        + company_pool_total_minor(result)
    )
    target_minor = effective_minor if refund_type == "None" else effective_minor - refund_amount
    if funded_minor > target_minor:
        raise HTTPException(
            status_code=409,
            detail="Refund funding baseline is inconsistent; review the ad's funding before continuing",
        )
    return result


def _financial_apply_relink(
    existing: dict[str, Any],
    requested: dict[str, Any],
    *,
    actor_name: str = "",
    receipt_labels: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Move an ad's committed funding onto a different receipt WITHOUT touching
    its money identity.

    A relink is the second — and only other — terminal-ad-capable primitive
    beside a refund. It re-points the ad's funding allocations at the receipt(s)
    the request supplies while preserving ``amountUSD``, ``spentUSD``,
    ``status``, ``refundType`` and payment status exactly as stored. The OLD
    receipt is freed purely by omission — usage is DERIVED from the allocation
    arrays, so dropping a receipt from them returns its money. Money is
    conserved: each funding pool's total is unchanged, only WHICH receipt backs
    it may move. This is what makes a relink safe on a Stopped/Canceled/
    Completed/Lost ad where every other edit is refused: it can never change how
    much the ad spent, only where that spend is backed. walletTransactions and
    every stop/refund baseline are left untouched (allocations are derived
    state — there is no reversal ledger to write).

    SETTLE variant: the ONE payment transition a relink may carry. When the
    customer pays a TERMINAL ad's outstanding debt, the request may flip
    paymentStatus not_paid -> paid TOGETHER WITH moving the committed funding
    from the due pool onto paid receipt(s). Conservation then holds across the
    pools as one sum (old paid + old due == new paid, to the cent) and nothing
    may remain in the due pool — a settled ad is an ordinary paid ad. The old
    unpaid receipt is freed by omission exactly like a plain relink, and
    amount/spend/status stay untouched. The reverse (paid -> not_paid) and a
    settle on a non-terminal or refund-active ad remain forbidden.
    """
    result = dict(existing)
    payment_status = _financial_ad_payment_status(existing)
    collection_method = str(existing.get("collectionMethod") or "")

    # A relink may move receipts and NOTHING else. Reject any attempt to ride a
    # money/lifecycle change in on the same request (only the funding receipt
    # mapping is allowed to differ from the stored row).
    for field in (
        "amountUSD",
        "amountLocal",
        "spentUSD",
        "spentLocal",
        "initialAmountUSD",
        "refundType",
        "refundAmount",
        "refundStatus",
        "topUps",
        "driverBudgetUSD",
    ):
        if field in requested:
            raise HTTPException(
                status_code=400,
                detail="A receipt relink cannot change the ad amount, spend, status or refund",
            )
    requested_status = requested.get("status")
    if requested_status is not None and str(requested_status) != str(
        existing.get("status") or ""
    ):
        raise HTTPException(
            status_code=400,
            detail="A receipt relink cannot change the ad amount, spend, status or refund",
        )
    requested_payment = requested.get("paymentStatus")
    new_payment_status = payment_status
    if requested_payment is not None:
        new_payment_status = _financial_ad_payment_status(
            {"paymentStatus": requested_payment}
        )
    # SETTLE gate: the only payment transition a relink may carry is
    # not_paid -> paid, and only on a terminal-STATUS ad with no active refund
    # (a refund's frozen baselines must never sit beside a flipped payment
    # status, and a live unpaid ad settles through the ordinary edit path
    # which funds the FULL budget). Everything else keeps the rejection.
    is_settle = new_payment_status != payment_status
    if is_settle and (
        payment_status != "not_paid"
        or new_payment_status != "paid"
        or str(existing.get("status") or "")
        not in {"Stopped", "Canceled", "Completed", "Lost"}
        or str(existing.get("refundType") or "None") not in {"", "None"}
    ):
        raise HTTPException(
            status_code=400,
            detail="A receipt relink cannot change the ad payment status",
        )

    old_paid = _financial_allocations(existing.get("receiptAllocations"), "receiptAllocations")
    old_due = _financial_allocations(existing.get("dueAllocations"), "dueAllocations")
    old_paid_minor = sum(
        _financial_minor(row["amountUSD"], "receiptAllocations") for row in old_paid
    )
    old_due_minor = sum(
        _financial_minor(row["amountUSD"], "dueAllocations") for row in old_due
    )

    new_paid = _financial_allocations(requested.get("receiptAllocations"), "receiptAllocations")
    new_due = _financial_allocations(requested.get("dueAllocations"), "dueAllocations")
    new_paid_minor = sum(
        _financial_minor(row["amountUSD"], "receiptAllocations") for row in new_paid
    )
    new_due_minor = sum(
        _financial_minor(row["amountUSD"], "dueAllocations") for row in new_due
    )

    # Money is conserved. A plain relink preserves EACH pool's committed total
    # to the cent; a settle moves the committed total ACROSS the pools (due ->
    # paid) while conserving their combined sum to the cent. Either way the
    # old receipt is freed by omission and the new one takes the exact same
    # amount — never more, never less.
    if is_settle:
        if new_due:
            raise HTTPException(
                status_code=400,
                detail="A settled ad must fund its whole committed amount from paid receipts",
            )
        if new_paid_minor != old_paid_minor + old_due_minor:
            raise HTTPException(
                status_code=400,
                detail="A receipt relink must preserve the ad's committed amount",
            )
    elif new_paid_minor != old_paid_minor or new_due_minor != old_due_minor:
        raise HTTPException(
            status_code=400,
            detail="A receipt relink must preserve the ad's committed amount",
        )
    if not new_paid and not new_due:
        raise HTTPException(
            status_code=400,
            detail="A receipt relink must fund the ad from a receipt",
        )

    paid_ids = [str(row["receiptId"]) for row in new_paid]
    due_ids = [str(row["receiptId"]) for row in new_due]
    linked_id = due_ids[0] if due_ids else ""

    if is_settle:
        # The debt is paid: the row becomes an ordinary paid ad. Collection
        # bookkeeping belongs to unpaid ads only — blank it exactly like
        # _financial_derive_ad and the refund-undo-to-paid path do.
        payment_status = "paid"
        collection_method = ""
        result["collectionMethod"] = ""
        result["collectionPayments"] = []
        result["paymentMethod"] = ""

    result["receiptAllocations"] = new_paid
    result["dueAllocations"] = new_due
    result["receiptIds"] = paid_ids
    result["fundingReceiptId"] = paid_ids[0] if paid_ids else ""
    result["dueAmountToUseUSD"] = _financial_usd(new_due_minor)
    # The moved USD rows are authoritative now; a leftover LYD mirror would let
    # the legacy due reader re-lock the receipt the relink just released.
    result["dueAmountToUseLYD"] = 0.0
    if payment_status == "not_paid" and collection_method == "driver":
        result["mergedPaidAllocations"] = new_paid
        result["hasMergedPaidFunds"] = bool(new_paid)
        result["linkedDeliveryReceiptId"] = linked_id or str(
            existing.get("linkedDeliveryReceiptId") or ""
        )
        result["receiptId"] = result["linkedDeliveryReceiptId"] or (
            paid_ids[0] if paid_ids else ""
        )
    else:
        result["mergedPaidAllocations"] = []
        result["hasMergedPaidFunds"] = False
        result["linkedDeliveryReceiptId"] = ""
        result["receiptId"] = linked_id if linked_id else (paid_ids[0] if paid_ids and payment_status == "paid" else "")  # as _financial_derive_ad
        if not result["receiptId"] and payment_status == "not_paid":  # company rows are never relinked: keep their receipt's link
            result["receiptId"] = _financial_shop_coverage_link(existing)
    result["isPaid"] = payment_status == "paid"
    result["paymentStatus"] = payment_status

    # Retarget historical baselines at the receipt that now backs the money.
    # The stop/refund baselines still name the VACATED receipt, and
    # _financial_receipt_ids counts baselines as live links — so the freed
    # receipt could never be deleted ("linked to ad funding") even though its
    # allocations were fully released. Amounts are left untouched; only the
    # receiptId strings move, and only when the mapping is unambiguous
    # (exactly one newly-introduced receipt, or one receipt left when the
    # relink consolidates onto an existing funder). A Stopped ad can be
    # re-stopped from this baseline, so it must never name the old receipt.
    old_ids = {
        str(row.get("receiptId") or "")
        for field in ("receiptAllocations", "dueAllocations", "mergedPaidAllocations")
        for row in (existing.get(field) or [])
        if isinstance(row, dict) and row.get("receiptId")
    }
    new_ids = set(paid_ids) | set(due_ids)
    vacated = {rid for rid in old_ids if rid and rid not in new_ids}
    introduced = sorted(rid for rid in new_ids if rid and rid not in old_ids)

    # Record the move in the ad's edit history (the ordinary edit path appends
    # client-side; relink/settle bypass it, which left these money moves
    # invisible in the history viewer). Same entry shape the client writes:
    # {editedAt, editedBy, changes:[{field, from, to}]}.
    _labels = receipt_labels or {}

    def _receipt_label(rid: str) -> str:
        return str(_labels.get(rid) or rid)

    _history_changes: list[dict[str, str]] = []
    if vacated or introduced:
        _history_changes.append({
            "field": "Funding Receipt",
            "from": ", ".join(sorted(_receipt_label(r) for r in vacated)) or "—",
            "to": ", ".join(sorted(_receipt_label(r) for r in introduced)) or "—",
        })
    if is_settle:
        _history_changes.append({"field": "Payment Status", "from": "Not Paid", "to": "Paid"})
    if _history_changes:
        _history = list(result.get("editHistory")) if isinstance(result.get("editHistory"), list) else []
        _history.append({
            "editedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "editedBy": actor_name or "System",
            "changes": _history_changes,
        })
        result["editHistory"] = _history
        result["editCount"] = len(_history)

    targets = introduced or sorted(new_ids)
    if vacated and len(targets) == 1:
        replacement = targets[0]

        def _retarget_rows(rows: Any) -> Any:
            if not isinstance(rows, list):
                return rows
            return [
                (
                    {**row, "receiptId": replacement}
                    if isinstance(row, dict) and str(row.get("receiptId") or "") in vacated
                    else row
                )
                for row in rows
            ]

        for baseline_name in ("refundAllocationBaseline", "refundDueBaseline"):
            if isinstance(result.get(baseline_name), list):
                result[baseline_name] = _retarget_rows(result[baseline_name])
            elif isinstance(result.get(baseline_name), dict):
                result[baseline_name] = {
                    key: _retarget_rows(value)
                    for key, value in result[baseline_name].items()
                }
        stop_baseline = result.get("stopAllocationBaseline")
        if isinstance(stop_baseline, dict):
            next_baseline = dict(stop_baseline)
            for key, value in stop_baseline.items():
                if isinstance(value, list):
                    next_baseline[key] = _retarget_rows(value)
            if str(next_baseline.get("dueLegacyReceiptId") or "") in vacated:
                next_baseline["dueLegacyReceiptId"] = replacement
            result["stopAllocationBaseline"] = next_baseline
    if is_settle and isinstance(result.get("stopAllocationBaseline"), dict):
        result["stopAllocationBaseline"] = settled_relink_stop_baseline(
            result, result["stopAllocationBaseline"], strict=False
        )
    return result


def _financial_validate_ad_plan(
    ad: dict[str, Any],
    *,
    locked_receipts: dict[str, Any],
    ad_rows: list[Any],
    current_ad_id: str,
) -> None:
    customer_id = validate_entity_id(ad.get("customerId"))
    paid = _financial_allocations(ad.get("receiptAllocations"), "receiptAllocations")
    _financial_validate_paid_receipts(
        paid,
        customer_id=customer_id,
        locked_receipts=locked_receipts,
        ad_rows=ad_rows,
        current_ad_id=current_ad_id,
    )
    due = _financial_allocations(ad.get("dueAllocations"), "dueAllocations")
    collection_method = str(ad.get("collectionMethod") or "")
    # The oldest Driver rows predate linkedDeliveryReceiptId and keep the delivery
    # receipt in receiptId; a refund folds their mirror into a due row there, and
    # reading the link alone answered "Invalid entity id". A set link still decides.
    linked = str(
        (ad.get("linkedDeliveryReceiptId") if collection_method == "driver" else "")
        or ad.get("receiptId")
        or ""
    )
    if due:
        if collection_method == "driver":
            _financial_validate_due_receipt(
                due,
                linked_receipt_id=validate_entity_id(linked),
                customer_id=customer_id,
                locked_receipts=locked_receipts,
                ad_rows=ad_rows,
                current_ad_id=current_ad_id,
                require_pending=False,
            )
        elif collection_method == "in_shop":
            _financial_validate_shop_due_receipt(
                due,
                linked_receipt_id=validate_entity_id(linked),
                customer_id=customer_id,
                locked_receipts=locked_receipts,
                ad_rows=ad_rows,
                current_ad_id=current_ad_id,
                require_unpaid=False,
            )
        else:
            raise HTTPException(status_code=400, detail="This ad cannot use due receipt funding")
    # Cap the ad's TOTAL draw per receipt across both pools (refund-undo / stop rebuild
    # allocations, so this re-take must fit what the receipt has left).
    _financial_validate_combined_capacity(
        paid,
        due,
        locked_receipts=locked_receipts,
        ad_rows=ad_rows,
        current_ad_id=current_ad_id,
    )


def _unpaid_receipt_growth_ctx() -> dict[str, Any]:
    return {
        "validate_entity_id": validate_entity_id, "financial_allocations": _financial_allocations,
        "financial_due_total": _financial_due_total, "financial_usage": _financial_usage, "financial_ad_due_usage": _financial_ad_due_usage,
        "financial_valid_rate": _financial_valid_rate, "financial_row_data": _financial_row_data,
        "user_has_permission": user_has_permission, "receipt_transfer_fields": RECEIPT_TRANSFER_FIELDS,
        "sanitize_str": sanitize_str, "iso_utc": _iso_utc,
        "assert_financial_period_open": assert_financial_period_open, "json_dumps": json_dumps,
        "financial_active_rows": _financial_active_rows, "lock_row": _clothes_lock_row,
        "financial_active_row_batches": _financial_active_row_batches,
        "write_row": _clothes_write_row, "financial_receipt_ids": _financial_receipt_ids,
        "postgres": str(get_engine().dialect.name or "") == "postgresql",
    }


def _ad_mutation_atomic(
    actor: dict[str, Any], body: AdMutationRequest
) -> tuple[dict[str, Any], list[str], bool]:
    actor_id = validate_entity_id(actor.get("id"))
    ad_id = validate_entity_id(body.adId)
    idem = sanitize_str(body.idempotencyKey, 120)
    clean_request = sanitize_json(body.data or {}) or {}
    debt_increase = _parse_unpaid_receipt_debt_increase(
        clean_request.pop(_UNPAID_RECEIPT_DEBT_INCREASE_FIELD, None),
        _unpaid_receipt_growth_ctx(),
    )
    # Request-only admin confirmation for a warned cross-page re-point; popped so never stored.
    meta_page_override = clean_request.pop("confirmMetaPageOverride", None) is True
    if set(clean_request) & META_AD_SERVER_FIELDS:
        raise HTTPException(status_code=403, detail="Meta synchronization fields are server-controlled")
    validate_relationship_ids(clean_request, "ad data")
    request_data_for_hash = dict(clean_request)
    if debt_increase is not None:
        request_data_for_hash[_UNPAID_RECEIPT_DEBT_INCREASE_FIELD] = {
            "receiptId": debt_increase["receiptId"],
            "amountUSD": debt_increase["amountUSD"],
            "expectedLastModified": debt_increase["expectedLastModified"],
        }
    if meta_page_override:
        # Confirmed vs unconfirmed are different requests; a replay of one must never stand in for the other.
        request_data_for_hash["confirmMetaPageOverride"] = True
    request_hash = _financial_request_hash(
        {
            "action": body.action,
            "adId": ad_id,
            "expectedLastModified": body.expectedLastModified,
            "data": request_data_for_hash,
        }
    )
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_FINANCIAL_LOCK
    with guard:
        with db_conn() as conn:
            _lock_idempotency_key(conn, idem, postgres=postgres, namespace="adFunding")
            prior = _financial_check_marker(
                _financial_get_marker(conn, AD_FUNDING_MUTATION_COLLECTION, "adFunding", idem),
                actor_id,
                request_hash,
            )
            if prior:
                # A response-loss retry is still a new read of the CURRENT
                # row. Its old idempotency marker must not restore access
                # after the actor loses their grant or creator ownership.
                replay_ad = _financial_entity_result(conn, "ads", str(prior.get("adId")))
                if replay_ad.get("deleted"):
                    raise HTTPException(status_code=404, detail="Ad not found")
                replay_data = replay_ad.get("data") or {}
                if not is_within_delivery_scope(actor, replay_data):
                    raise HTTPException(status_code=403, detail="Forbidden")
                replay_creator = replay_ad.get("createdBy") or replay_data.get("createdBy") or replay_data.get("creatorId")
                can_read = user_has_permission(actor, "ads", "view", record_creator_id=str(replay_creator or ""))
                can_repeat_action = (
                    user_has_permission(actor, "ads", "add") and str(replay_creator or "") == actor_id
                    if body.action == "create"
                    else user_has_permission(actor, "ads", "edit", record_creator_id=str(replay_creator or ""))
                )
                # Read-only staff can confirm an already committed request;
                # action-only staff retain the ordinary mutation-response
                # contract, but a former creator cannot open reassigned data.
                if not can_read and not can_repeat_action:
                    raise HTTPException(status_code=403, detail="Forbidden")
                return (
                    replay_ad,
                    list(prior.get("updatedReceiptIds") or []),
                    True,
                )

            initial_row = _clothes_lock_row(conn, "ads", ad_id, postgres=False)
            initial_data = _financial_row_data(initial_row) if initial_row else {}
            # Some legacy data_json payloads lack creator fields even though
            # the authoritative entities.created_by column is populated. Feed
            # that DB ownership into the mutation merge so an ordinary edit
            # cannot discard or replace it with the editor's identity.
            if initial_row and initial_row.get("created_by") is not None:
                initial_data["createdBy"] = str(initial_row["created_by"])
            if body.action == "create":
                if not user_has_permission(actor, "ads", "add"):
                    raise HTTPException(status_code=403, detail="Forbidden")
                if not is_within_delivery_scope(actor, clean_request):
                    raise HTTPException(status_code=403, detail="Forbidden")
                if initial_row:
                    raise HTTPException(status_code=409, detail="Ad ID already exists")
            else:
                if not initial_row or bool(initial_row["deleted"]):
                    raise HTTPException(status_code=404, detail="Ad not found")
                if body.expectedLastModified is None:
                    raise HTTPException(status_code=400, detail="expectedLastModified is required")

            # Discover both old and requested receipt identities before taking
            # row locks. Re-reading the ad after the locks detects any race.
            discovery = dict(initial_data)
            discovery.update(clean_request)
            receipt_ids = _financial_receipt_ids(discovery) | _financial_receipt_ids(initial_data) | company_row_receipt_ids(initial_data)
            if debt_increase is not None:
                receipt_ids.add(str(debt_increase["receiptId"]))
            locked_receipts = _financial_lock_receipts(conn, receipt_ids, postgres=postgres)
            ad_row = _clothes_lock_row(conn, "ads", ad_id, postgres=postgres)
            if body.action == "create":
                if ad_row:
                    raise HTTPException(status_code=409, detail="Ad ID already exists")
                existing: dict[str, Any] | None = None
            else:
                if not ad_row or bool(ad_row["deleted"]):
                    raise HTTPException(status_code=404, detail="Ad not found")
                if int(ad_row["last_modified"]) != int(body.expectedLastModified):
                    raise HTTPException(status_code=409, detail="Conflict: ad has changed")
                existing = _financial_row_data(ad_row)
                if not is_within_delivery_scope(actor, existing):
                    raise HTTPException(status_code=403, detail="Forbidden")
                if ad_row.get("created_by") is not None:
                    existing["createdBy"] = str(ad_row["created_by"])
                creator = ad_row.get("created_by") or existing.get("creatorId")
                if not user_has_permission(
                    actor, "ads", "edit", record_creator_id=str(creator or "")
                ):
                    raise HTTPException(status_code=403, detail="Forbidden")
                if (_financial_receipt_ids(existing) | company_row_receipt_ids(existing)) - set(locked_receipts):
                    raise HTTPException(status_code=409, detail="Conflict: ad funding has changed")

            enforce_ad_photo_mutation_permissions(
                clean_request, existing,
                can_upload=user_has_permission(actor, "ads", "uploadPhotos"),
                can_view=user_has_permission(actor, "ads", "viewPhotos"),
            )
            require_data_url_media(COUNTED_MEDIA_FIELDS.get("ads") or (), clean_request, existing)
            is_refund = body.action == "update" and "refundType" in clean_request
            # A receipt relink is the only other terminal-ad-capable edit. It
            # moves the ad's committed funding onto a different receipt while
            # preserving amount/spend/status (its SETTLE variant may also flip
            # a terminal debt not_paid -> paid while moving that committed
            # total due -> paid, conserved — see _financial_apply_relink), so
            # — like a refund — it is exempt from the terminal block below.
            # The two are mutually exclusive: a request that asks for both is
            # rejected outright rather than silently doing one of them.
            relink_requested = (
                body.action == "update" and clean_request.get("relinkReceiptOnly") is True
            )
            if relink_requested and is_refund:
                raise HTTPException(
                    status_code=400, detail="A receipt relink cannot also refund the ad"
                )
            is_relink = relink_requested and not is_refund
            if existing is not None and not is_refund and not is_relink and (
                str(existing.get("status") or "") in {"Stopped", "Canceled", "Completed", "Lost"}
                or (existing.get("refundType") and str(existing.get("refundType")) != "None")
            ):
                raise HTTPException(status_code=409, detail="A terminal or refunded ad cannot be edited")
            ad_rows = _financial_active_rows(conn, "ads")
            is_topup = body.action == "update" and "topUps" in clean_request and not is_refund and not is_relink
            receipt_reconciliations: list[tuple[str, Any, dict[str, Any], Any]] = []
            refund_receipt_ids: list[str] = []
            if debt_increase is not None and (is_refund or is_relink or is_topup):
                raise HTTPException(
                    status_code=400,
                    detail="Receipt debt cannot be increased during this ad operation",
                )
            if not is_refund and not is_relink:
                receipt_reconciliations = _reconcile_unpaid_receipt_debt(
                    conn,
                    actor,
                    debt_increase,
                    clean_request,
                    existing,
                    locked_receipts=locked_receipts,
                    ad_rows=ad_rows,
                    ad_id=ad_id,
                    ctx=_unpaid_receipt_growth_ctx(),
                )
                locked_receipts = dict(locked_receipts)
                for receipt_id, _row, _data, validation_row in receipt_reconciliations:
                    locked_receipts[receipt_id] = validation_row
            if is_refund:
                if existing is None:
                    raise HTTPException(status_code=409, detail="Conflict: ad has changed")
                saved_data = restore_released_due_baselines(existing, _financial_apply_refund(actor, clean_request, existing), locked_receipts, _financial_row_data)
                # Receipts follow the refund (stop order) BEFORE validation, so an undo fits the receipt it re-grew.
                locked_receipts = dict(locked_receipts)
                refund_receipt_ids = follow_receipts_after_refund(conn, actor, actor_id=actor_id, ad_id=ad_id, before=existing, after=saved_data, locked_receipts=locked_receipts, ad_rows=ad_rows, ctx=_COMPANY_DEBT_COVERAGE_CTX, growth_ctx=_unpaid_receipt_growth_ctx())
                _financial_validate_ad_plan(
                    saved_data,
                    locked_receipts=locked_receipts,
                    ad_rows=ad_rows,
                    current_ad_id=ad_id,
                )
            elif is_relink:
                if existing is None:
                    raise HTTPException(status_code=409, detail="Conflict: ad has changed")
                refuse_unpriced_lyd_debt(existing)  # u1#3: a relink zeroed it, a settle-relink forgave it
                _relink_labels = {}
                for _rid, _rrow in (locked_receipts or {}).items():
                    if not _rrow:
                        continue
                    _rdata = _financial_row_data(_rrow)
                    _relink_labels[str(_rid)] = str(
                        _rdata.get("serialNumber")
                        or _rdata.get("finalReceiptNo")
                        or _rdata.get("tempReceiptNo")
                        or _rid
                    )
                saved_data = _financial_apply_relink(
                    existing,
                    clean_request,
                    actor_name=sanitize_str(str(actor.get("name") or ""), 120),
                    receipt_labels=_relink_labels,
                )
                receipt_reconciliations = _reconcile_relinked_unpaid_receipt_debt(conn, actor, saved_data, existing, locked_receipts=locked_receipts, ad_rows=ad_rows, ad_id=ad_id, ctx=_unpaid_receipt_growth_ctx())
                locked_receipts = {**locked_receipts, **{rid: row for rid, _r, _d, row in receipt_reconciliations}}
                _financial_validate_ad_plan(
                    saved_data,
                    locked_receipts=locked_receipts,
                    ad_rows=ad_rows,
                    current_ad_id=ad_id,
                )
            else:
                prepared_request = dict(clean_request)
                if is_topup:
                    if existing is None:
                        raise HTTPException(status_code=409, detail="Conflict: ad has changed")
                    if _financial_ad_payment_status(existing) != "paid" or str(existing.get("status") or "") in {
                        "Canceled", "Completed", "Lost", "Stopped"
                    } or (existing.get("refundType") and existing.get("refundType") != "None"):
                        raise HTTPException(status_code=409, detail="Only active paid ads can be topped up")
                    topups, topup_total = _financial_topups(clean_request.get("topUps"))
                    old_topups = existing.get("topUps") if isinstance(existing.get("topUps"), list) else []
                    old_topup_total = sum(
                        _financial_minor(row.get("amount"), "stored top-up")
                        for row in old_topups
                        if isinstance(row, dict)
                    )
                    old_amount = _financial_minor(existing.get("amountUSD"), "ad amount")
                    base_minor = _financial_minor(existing.get("initialAmountUSD"), "initial ad amount") \
                        if existing.get("initialAmountUSD") is not None \
                        else max(old_amount - old_topup_total, 0)
                    expected_total = base_minor + topup_total
                    supplied_allocations = _financial_allocations(
                        clean_request.get("receiptAllocations", existing.get("receiptAllocations")),
                        "receiptAllocations",
                        allow_empty=company_pool_total_minor(existing) > 0,
                    )
                    funded_total = sum(_financial_minor(row["amountUSD"], "allocation") for row in supplied_allocations) + company_pool_total_minor(existing)
                    if funded_total != expected_total:
                        raise HTTPException(status_code=400, detail="Top-up allocations do not match the server total")
                    prepared_request = {
                        **existing,
                        **clean_request,
                        "topUps": topups,
                        "receiptAllocations": supplied_allocations,
                    }
                    # initialEndDate is the base only while saved top-ups exist: an empty or emptied list
                    # left it behind an end date moved in Edit Ad, and the old end silently came back.
                    base_end_raw = str((existing.get("initialEndDate") if old_topups else None) or existing.get("endDate") or "")
                    if base_end_raw:
                        try:
                            base_end = datetime.fromisoformat(base_end_raw.replace("Z", "+00:00"))
                        except ValueError:
                            raise HTTPException(status_code=409, detail="Stored ad end date is invalid")
                        if base_end.tzinfo is None:
                            base_end = base_end.replace(tzinfo=timezone.utc)
                        extension_days = sum(int(row.get("extendDays") or 0) for row in topups)
                        prepared_request["initialEndDate"] = _iso_utc(base_end)
                        try:  # a stored end date near year 9999 cannot move further
                            prepared_request["endDate"] = _iso_utc(base_end + timedelta(days=extension_days))
                        except (OverflowError, ValueError):
                            raise HTTPException(status_code=400, detail="Invalid top-up extension")
                refuse_unpriced_lyd_edit(existing, prepared_request)  # u1#3: the edit detached or guessed it; Paid / Won't Pay settle all of it
                saved_data = _financial_derive_ad(
                    actor,
                    prepared_request,
                    existing,
                    locked_receipts=locked_receipts,
                    ad_rows=ad_rows,
                    current_ad_id=ad_id if existing else None,
                )
                settle_lyd_figure_after_edit(existing, saved_data, actor=actor, ad_id=ad_id, audit=lambda *a: audit(*a, conn=conn))  # backstop on the saved row: refuse, or clear a figure Paid/Won't Pay settles or a trip back would revive
                if is_topup:
                    saved_data["initialAmountUSD"] = _financial_usd(base_minor)

            if not is_within_delivery_scope(actor, saved_data):
                raise HTTPException(status_code=403, detail="Forbidden")

            # A customer confirmation belongs to one exact remaining amount.
            # Preserve it across unrelated edits, but never carry it across a
            # changed budget/spend (including refund-derived spend changes).
            _financial_clear_changed_remaining_confirmation(existing, saved_data)
            assert_financial_period_open("ads", existing, conn=conn)
            assert_financial_period_open("ads", saved_data, conn=conn)

            # Completes an accounting-neutral Meta draft and records who did it.
            stamp_import_completion(existing, saved_data, actor_id, conn)
            guard_meta_ad_page_link(conn, existing, saved_data, actor=actor, override_confirmed=meta_page_override)

            # The customer itself must be active; funding receipts were already
            # locked in deterministic order above.
            customer_id = validate_entity_id(saved_data.get("customerId"))
            customer_row = _clothes_lock_row(conn, "customers", customer_id, postgres=postgres)
            if not customer_row or bool(customer_row["deleted"]):
                raise HTTPException(status_code=404, detail=(customer_row and _merged_customer_detail(customer_row)) or "Ad customer not found")
            _cust_name = _customer_name_stamp(json_loads(customer_row.get("data_json") or "{}"))
            if _cust_name:  # the locked customer's own name: never a client label or the previous customer's
                saved_data["customerName"] = _cust_name

            updated_receipt_ids: list[str] = []
            for receipt_id, receipt_row, receipt_data, _validation_row in receipt_reconciliations:
                _clothes_write_row(conn, receipt_row, receipt_data)
                updated_receipt_ids.append(receipt_id)
            updated_receipt_ids += refund_receipt_ids  # written by the refund branch above, in this transaction
            if body.action == "create":
                saved = _insert_entity_in_transaction(conn, "ads", ad_id, saved_data, actor_id)
            else:
                if ad_row is None:
                    raise HTTPException(status_code=409, detail="Conflict: ad has changed")
                saved = _clothes_write_row(conn, ad_row, saved_data)
            _financial_insert_marker(
                conn,
                AD_FUNDING_MUTATION_COLLECTION,
                "adFunding",
                idem,
                actor_id,
                request_hash,
                {"adId": ad_id, "updatedReceiptIds": updated_receipt_ids},
            )
            return saved, updated_receipt_ids, False


def _financial_stop_baseline(ad: dict[str, Any]) -> dict[str, Any]:
    stored = ad.get("stopAllocationBaseline")
    if isinstance(stored, dict):
        receipt = _financial_allocations(stored.get("receipt"), "stop baseline receipt")
        due = _financial_allocations(stored.get("due"), "stop baseline due")
        merged = _financial_allocations(stored.get("merged"), "stop baseline merged")
        legacy = _financial_minor(stored.get("dueLegacy"), "stop baseline legacy due")
        legacy_receipt_id = str(
            stored.get("dueLegacyReceiptId")
            or _financial_legacy_due_receipt_id(ad)
            or ""
        )
        return {
            "receipt": receipt,
            "due": due,
            "merged": merged,
            "dueLegacy": _financial_usd(legacy),
            "dueLegacyReceiptId": legacy_receipt_id if legacy > 0 else "",
            "paymentStatus": str(stored.get("paymentStatus") or ""),
        }
    receipt = _financial_allocations(ad.get("receiptAllocations"), "receiptAllocations")
    due = _financial_allocations(ad.get("dueAllocations"), "dueAllocations")
    merged = _financial_allocations(ad.get("mergedPaidAllocations"), "mergedPaidAllocations")
    legacy = 0
    legacy_receipt_id = ""
    if not due:
        legacy_receipt_id = _financial_legacy_due_receipt_id(ad)
        if legacy_receipt_id:
            legacy = _financial_ad_due_usage(ad, legacy_receipt_id)
    return {
        "receipt": receipt,
        "due": due,
        "merged": merged,
        "dueLegacy": _financial_usd(legacy),
        "dueLegacyReceiptId": legacy_receipt_id if legacy > 0 else "",
        "paymentStatus": _financial_ad_payment_status(ad),
    }


def _financial_apply_stop(ad: dict[str, Any], spent_minor: int) -> dict[str, Any]:
    amount_minor = _financial_minor(ad.get("amountUSD"), "ad amount")
    if spent_minor < 0 or spent_minor > amount_minor:
        raise HTTPException(status_code=400, detail="Spent amount must be between zero and the ad amount")
    baseline = settled_relink_stop_baseline(ad, _financial_stop_baseline(ad))
    receipt_map = _financial_allocation_map(baseline.get("receipt"))
    due_map = _financial_allocation_map(baseline.get("due"))
    legacy_minor = _financial_minor(baseline.get("dueLegacy"), "stop baseline legacy due")
    linked_id = str(
        baseline.get("dueLegacyReceiptId")
        or _financial_legacy_due_receipt_id(ad)
        or ""
    )
    entries: list[tuple[str, str, int]] = [
        *(('receipt', receipt_id, amount) for receipt_id, amount in sorted(receipt_map.items())),
        *(('due', receipt_id, amount) for receipt_id, amount in sorted(due_map.items())),
    ]
    if legacy_minor and linked_id:
        entries.append(("legacyDue", linked_id, legacy_minor))
    pool_total = sum(entry[2] for entry in entries)
    company_minor = company_pool_total_minor(ad)  # company money is spend capacity too (never re-planned)
    if spent_minor < company_minor:
        # Company money above the real spend goes back to the company; the
        # caller books it (release_company_coverage) in the same transaction.
        ad, company_minor = return_company_money(ad, spent_minor), spent_minor
    baseline_payment = str(baseline.get("paymentStatus") or "")
    payment_status = (
        baseline_payment
        if baseline_payment in {"paid", "not_paid", "wont_pay"}
        else _financial_ad_payment_status(ad)
    )
    if pool_total > 0 and spent_minor > pool_total + company_minor and not _financial_unfunded_spend_is_debt(ad, payment_status):
        # Neither coverage alone (receipt canceled) nor a Not Paid budget's partial funding caps the real spend.
        raise HTTPException(status_code=409, detail="Spent amount exceeds the ad's funding baseline")
    customer_spent = max(spent_minor - company_minor, 0)  # only the customer's pools shrink on a stop
    is_mixed_shop_debt = (
        _financial_ad_payment_status(ad) == "not_paid"
        and str(ad.get("collectionMethod") or "") == "in_shop"
        and bool(receipt_map)
        and bool(due_map or (legacy_minor and linked_id))
    )
    if is_mixed_shop_debt:
        # Spend already-paid money first.  Only the part Facebook spent above
        # that paid portion remains promised on the unpaid receipt.  A
        # proportional split would unnecessarily keep customer debt locked.
        plan: dict[tuple[str, str], int] = {}
        remaining_spent = customer_spent
        for kind, receipt_id, capacity in entries:
            if kind != "receipt":
                continue
            used = min(capacity, remaining_spent)
            plan[(kind, receipt_id)] = used
            remaining_spent -= used
        for kind, receipt_id, capacity in entries:
            if kind == "receipt":
                continue
            used = min(capacity, remaining_spent)
            plan[(kind, receipt_id)] = used
            remaining_spent -= used
        if remaining_spent > 0 and not _financial_unfunded_spend_is_debt(ad, payment_status):  # else owed on the ad, as the check above says
            raise HTTPException(
                status_code=409,
                detail="Spent amount exceeds the ad's funding baseline",
            )
    else:
        plan = _financial_proportional_plan(entries, customer_spent)
    receipt_plan = [
        {"receiptId": receipt_id, "amountUSD": _financial_usd(plan[("receipt", receipt_id)])}
        for receipt_id in sorted(receipt_map)
        if plan[("receipt", receipt_id)] > 0
    ]
    due_plan = [
        {"receiptId": receipt_id, "amountUSD": _financial_usd(plan[("due", receipt_id)])}
        for receipt_id in sorted(due_map)
        if plan[("due", receipt_id)] > 0
    ]
    result = dict(ad)
    result["paymentStatus"] = payment_status
    result["isPaid"] = payment_status == "paid"
    result["stopAllocationBaseline"] = baseline
    result["receiptAllocations"] = receipt_plan
    result["dueAllocations"] = due_plan
    if payment_status == "not_paid" and str(result.get("collectionMethod") or "") == "driver":
        result["mergedPaidAllocations"] = [dict(row) for row in receipt_plan]
    else:
        result["mergedPaidAllocations"] = []
    due_total = sum(plan[("due", receipt_id)] for receipt_id in due_map)
    if legacy_minor and linked_id:
        due_total += plan[("legacyDue", linked_id)]
    result["dueAmountToUseUSD"] = _financial_usd(due_total)
    # Any LYD-only mirror has now been folded into the exact USD baseline.
    # Leaving it behind would make a zero-spend re-stop fall back to the stale
    # original LYD debt and lock the receipt again.
    result["dueAmountToUseLYD"] = 0.0
    result["receiptIds"] = [row["receiptId"] for row in receipt_plan]
    result["fundingReceiptId"] = receipt_plan[0]["receiptId"] if receipt_plan else ""
    result["hasMergedPaidFunds"] = bool(receipt_plan) and payment_status == "not_paid"
    if payment_status == "paid":
        result["collectionMethod"] = ""
        result["collectionPayments"] = []
        result["paymentMethod"] = ""
        result["linkedDeliveryReceiptId"] = ""
        result["receiptId"] = receipt_plan[0]["receiptId"] if receipt_plan else ""
    result["status"] = "Stopped"
    result["spentUSD"] = _financial_usd(spent_minor)
    if not result.get("stoppedAt"):
        result["stoppedAt"] = _iso_utc()
    result["lastUpdated"] = _iso_utc()
    return result


def _financial_ad_reconciliation_ready(ad: dict[str, Any]) -> bool:
    """True from the Libyan calendar day after the stored ad end date."""
    raw = str(ad.get("endDate") or "").strip()
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}(?:.*)?", raw):
        return False
    try:
        end_day = datetime.strptime(raw[:10], "%Y-%m-%d").date()
    except ValueError:
        return False
    return _business_today() > end_day  # same business-day rule as the month close


def _ad_stop_atomic(
    actor: dict[str, Any], ad_id_raw: str, body: AdStopRequest
) -> tuple[dict[str, Any], list[dict[str, Any]], bool]:
    actor_id = validate_entity_id(actor.get("id"))
    ad_id = validate_entity_id(ad_id_raw)
    if not user_has_permission(actor, "ads", "stopAd"):
        raise HTTPException(status_code=403, detail="Forbidden")
    idem = sanitize_str(body.idempotencyKey, 120)
    request_identity = {
        "adId": ad_id,
        "spentMinorUSD": body.spentMinorUSD,
        "expectedLastModified": body.expectedLastModified,
    }
    # Keep false/omitted requests compatible with stop markers written by the
    # previous release; only the new affirmative confirmation changes identity.
    if body.customerInformed:
        request_identity["customerInformed"] = True
    request_hash = _financial_request_hash(request_identity)
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_FINANCIAL_LOCK
    with guard:
        with db_conn() as conn:
            _lock_idempotency_key(conn, idem, postgres=postgres, namespace="adStop")
            prior = _financial_check_marker(
                _financial_get_marker(conn, AD_STOP_MUTATION_COLLECTION, "adStop", idem),
                actor_id,
                request_hash,
            )
            if prior:
                replay_ad = _financial_entity_result(conn, "ads", str(prior.get("adId")))
                if replay_ad.get("deleted"):
                    raise HTTPException(status_code=404, detail="Ad not found")
                if not is_within_delivery_scope(actor, replay_ad.get("data") or {}):
                    raise HTTPException(status_code=403, detail="Forbidden")
                return replay_ad, [_financial_entity_result(conn, "receipts", str(value)) for value in prior.get("updatedReceiptIds", [])], True
            initial = _clothes_lock_row(conn, "ads", ad_id, postgres=False)
            if not initial or bool(initial["deleted"]):
                raise HTTPException(status_code=404, detail="Ad not found")
            initial_data = _financial_row_data(initial)
            if not user_has_permission(actor, "ads", "view", record_creator_id=str(initial.get("created_by") or initial_data.get("creatorId") or "")):
                raise HTTPException(status_code=403, detail="Forbidden")  # stop only an ad you can see (viewOwn + stopAd)
            assert_financial_period_open("ads", initial_data, conn=conn)
            locked_receipts = _financial_lock_receipts(
                conn, _financial_receipt_ids(initial_data) | company_row_receipt_ids(initial_data), postgres=postgres
            )
            ad_row = _clothes_lock_row(conn, "ads", ad_id, postgres=postgres)
            if not ad_row or bool(ad_row["deleted"]):
                raise HTTPException(status_code=404, detail="Ad not found")
            if int(ad_row["last_modified"]) != int(body.expectedLastModified):
                raise HTTPException(status_code=409, detail="Conflict: ad has changed")
            ad = _financial_row_data(ad_row)
            if not is_within_delivery_scope(actor, ad):
                raise HTTPException(status_code=403, detail="Forbidden")
            if (_financial_receipt_ids(ad) | company_row_receipt_ids(ad)) - set(locked_receipts):
                raise HTTPException(status_code=409, detail="Conflict: ad funding has changed")
            status = str(ad.get("status") or "")
            completed_too_early = status == "Completed" and not _financial_ad_reconciliation_ready(ad)
            if status in {"Canceled", "Lost"} or completed_too_early or (
                ad.get("refundType") and str(ad.get("refundType")) != "None"
            ):
                raise HTTPException(status_code=409, detail="A terminal or refunded ad cannot be stopped")
            if str(ad.get("metaImportState") or "") == "needs_completion" or str(ad.get("paymentStatus") or "").strip().lower() == "pending_setup":
                # An unfinished Meta import has no customer or budget yet: say so
                # instead of failing later with a raw "Invalid entity id".
                raise HTTPException(status_code=409, detail="Complete this imported Meta ad (customer and payment) before stopping it")
            refuse_unpriced_lyd_debt(ad)  # u1#3: the stop zeroed an LYD-only debt no trusted rate prices (server/legacy_lyd_debt.py)
            plan = _financial_apply_stop(ad, int(body.spentMinorUSD))
            plan = confirm_final_ad_spend(
                plan,
                ad,
                actor,
                int(body.spentMinorUSD),
                _iso_utc,
                sanitize_str,
            )
            amount_minor = _financial_minor(plan.get("amountUSD"), "ad amount")
            new_remaining_minor = max(amount_minor - int(body.spentMinorUSD), 0)
            confirmed_remaining_minor = _financial_confirmed_remaining_minor(ad)
            existing_confirmation_applies = (
                new_remaining_minor > 0
                and confirmed_remaining_minor is not None
                and confirmed_remaining_minor == new_remaining_minor
            )
            fresh_confirmation = (
                body.customerInformed is True and new_remaining_minor > 0
            )
            informed = existing_confirmation_applies or fresh_confirmation
            plan["remainingCustomerInformed"] = informed
            if existing_confirmation_applies:
                plan["remainingCustomerInformedAt"] = (
                    ad.get("remainingCustomerInformedAt") or _iso_utc()
                )
                plan["remainingCustomerInformedBy"] = (
                    ad.get("remainingCustomerInformedBy") or actor_id
                )
            elif fresh_confirmation:
                # The remainder changed, so this is a new confirmation. Do not
                # reuse the timestamp/person from the amount confirmed before.
                plan["remainingCustomerInformedAt"] = _iso_utc()
                plan["remainingCustomerInformedBy"] = actor_id
            else:
                plan.pop("remainingCustomerInformedAt", None)
                plan.pop("remainingCustomerInformedBy", None)
            ad_rows = _financial_active_rows(conn, "ads")
            plan = restore_released_due_baselines(ad, plan, locked_receipts, _financial_row_data)
            released_receipt_ids = release_company_coverage(conn, actor_id=actor_id, ad_id=ad_id, before=ad, after=plan, locked_receipts=locked_receipts, trigger="stop", ctx=_COMPANY_DEBT_COVERAGE_CTX)
            updated_receipt_ids = _reconcile_stopped_unpaid_receipt_debt(conn, actor, plan, ad, locked_receipts=locked_receipts, ad_rows=ad_rows, ad_id=ad_id, ctx=_unpaid_receipt_growth_ctx())
            updated_receipt_ids += shrink_grown_receipt_after_release(conn, actor, ad_id=ad_id, before=ad, after=plan, released_receipt_ids=released_receipt_ids, already_reconciled=updated_receipt_ids, locked_receipts=locked_receipts, ad_rows=ad_rows, growth_ctx=_unpaid_receipt_growth_ctx())
            updated_receipt_ids = list(dict.fromkeys([*released_receipt_ids, *updated_receipt_ids]))
            _financial_validate_ad_plan(
                plan,
                locked_receipts=locked_receipts,
                ad_rows=ad_rows,
                current_ad_id=ad_id,
            )
            saved = _clothes_write_row(conn, ad_row, plan)
            _financial_insert_marker(
                conn,
                AD_STOP_MUTATION_COLLECTION,
                "adStop",
                idem,
                actor_id,
                request_hash,
                {"adId": ad_id, "updatedReceiptIds": updated_receipt_ids},
            )
            return saved, [_financial_entity_result(conn, "receipts", value) for value in updated_receipt_ids], False


def _financial_release_canceled_due(
    conn: Any,
    receipt_id: str,
    ad_rows: list[Any],
    *,
    postgres: bool,
    actor: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    affected = [
        row
        for row in ad_rows
        if receipt_id in _financial_receipt_ids(_financial_row_data(row))
        and _financial_ad_holds_due_promise(_financial_row_data(row), receipt_id)  # a $0 stop / full refund keeps it in a frozen baseline
    ]
    saved: list[dict[str, Any]] = []
    for discovered in sorted(affected, key=lambda row: str(row.get("id") or "")):
        ad_row = _clothes_lock_row(
            conn, "ads", str(discovered["id"]), postgres=postgres
        )
        if not ad_row or bool(ad_row["deleted"]):
            continue
        ad = _financial_row_data(ad_row)
        if _financial_ad_due_usage(ad, receipt_id) <= 0 and financial_period_is_closed("ads", ad, conn=conn):
            continue  # only a frozen baseline links this closed-month ad, and its month refuses the re-stop/undo too: leave it, don't 423 the cancel
        is_shop_link = (
            _financial_ad_payment_status(ad) == "not_paid"
            and str(ad.get("collectionMethod") or "") == "in_shop"
            and str(ad.get("receiptId") or "") == receipt_id
        )
        legacy_due_receipt_id = _financial_legacy_due_receipt_id(ad)
        due = [
            dict(entry)
            for entry in (ad.get("dueAllocations") or [])
            if isinstance(entry, dict) and str(entry.get("receiptId") or "") != receipt_id
        ]
        ad["dueAllocations"] = due
        # Zero the mirror for every identity the due reader recognizes —
        # including the oldest driver rows linked only via receiptId —
        # so a canceled receipt never keeps backing an ad budget.
        if legacy_due_receipt_id == receipt_id or is_shop_link:
            ad["dueAmountToUseUSD"] = 0.0
            ad["dueAmountToUseLYD"] = 0.0
            ad.pop("refundDueLegacyLYD", None)  # u1#3: an undo must not bring the debt back beside the canceled receipt
        if is_shop_link:
            ad["receiptId"] = ""
        baseline = ad.get("stopAllocationBaseline")
        if isinstance(baseline, dict):
            next_baseline = dict(baseline)
            next_baseline["due"] = [
                dict(entry)
                for entry in (baseline.get("due") or [])
                if isinstance(entry, dict) and str(entry.get("receiptId") or "") != receipt_id
            ]
            baseline_legacy_receipt_id = str(
                baseline.get("dueLegacyReceiptId")
                or legacy_due_receipt_id
                or ""
            )
            if baseline_legacy_receipt_id == receipt_id:
                next_baseline["dueLegacy"] = 0.0
                next_baseline["dueLegacyReceiptId"] = ""
            ad["stopAllocationBaseline"] = next_baseline
        if isinstance(ad.get("refundDueBaseline"), list):
            ad["refundDueBaseline"] = [
                dict(entry)
                for entry in ad["refundDueBaseline"]
                if isinstance(entry, dict) and str(entry.get("receiptId") or "") != receipt_id
            ]
        assert_financial_period_open("ads", _financial_row_data(ad_row), conn=conn)  # closed month: 423, not a silent rewrite
        assert_financial_period_open("ads", ad, conn=conn)
        record_receipt_cancel_trail(_financial_row_data(ad_row), ad, receipt_id=receipt_id, actor=actor, ad_id=str(discovered["id"]), audit=lambda *a: audit(*a, conn=conn))  # u1#3: a cleared old LYD figure stays in the history and the audit log
        saved.append(_clothes_write_row(conn, ad_row, ad))
    return saved


def _financial_reclassify_ad_for_paid_receipt(
    ad: dict[str, Any], receipt_id: str, *, actor_id: str, implied_cap: int = 0
) -> dict[str, Any] | None:
    """Move one receipt's due promise into paid funding without changing value.

    Older ads can store explicit due money in a legacy dueAmount mirror instead
    of an allocation row. Capacity is checked for the complete batch before
    any row is written. A receipt reference with zero due remains provenance
    only and never mints an allocation.
    """
    payment_status = _financial_ad_payment_status(ad)
    collection_method = str(ad.get("collectionMethod") or "")
    is_driver_link = (
        payment_status == "not_paid"
        and collection_method == "driver"
        and str(ad.get("linkedDeliveryReceiptId") or ad.get("receiptId") or "")
        == receipt_id
    )
    is_shop_link = (
        payment_status == "not_paid"
        and collection_method == "in_shop"
        and str(ad.get("receiptId") or "") == receipt_id
    )

    paid_map = _financial_allocation_map(ad.get("receiptAllocations"))
    due_map = _financial_allocation_map(ad.get("dueAllocations"))
    moved_minor = due_map.pop(receipt_id, 0)
    if moved_minor == 0 and (is_driver_link or is_shop_link):
        moved_minor = _financial_ad_due_usage(ad, receipt_id)
    if (
        moved_minor == 0
        and is_driver_link
        and not due_map
        and (isinstance(ad.get("receiptAllocations"), list) or isinstance(ad.get("dueAllocations"), list))
    ):
        # The Meta-import shape: a driver link with NO due row anywhere — the
        # money is the customer's cash the driver collects. Once the receipt
        # is PAID that cash IS its balance, so the remainder settles from it,
        # bounded by remaining capacity (UNDERPAID collections settle only as
        # far as the cash). Only the MODERN allocation-array shape qualifies —
        # legacy no-ledger amounts are unreliable and would mint money (same
        # rule as _financial_rowless_driver_gap).
        gap = (
            _financial_ad_effective_amount(ad)
            - sum(paid_map.values())
            - sum(_financial_allocation_map(ad.get("companyFundingAllocations")).values())
            - _financial_ad_direct_coverage(ad)
        )
        moved_minor = max(min(gap, implied_cap), 0)
    # The direct mirror fallback likewise only speaks for rowless ads: with
    # due rows surviving for other receipts, the scalar is their sum and
    # converting it would mint the same money a second time. Its LYD half
    # converts only at a trusted ad rate, like the due reader: an unpriced
    # mirror stays provenance (the readers count it as $0), never guessed dollars.
    if moved_minor == 0 and is_shop_link and not due_map:
        moved_minor = _financial_minor(
            ad.get("dueAmountToUseUSD"), "stored legacy shop due allocation"
        )
        if moved_minor == 0 and ad.get("dueAmountToUseLYD"):
            moved_minor = _financial_legacy_lyd_due_minor(
                ad, "stored legacy shop due allocation"
            )

    stop_baseline = ad.get("stopAllocationBaseline")
    stop_paid: dict[str, int] = {}
    stop_due: dict[str, int] = {}
    stop_moved = 0
    stop_legacy = 0
    if isinstance(stop_baseline, dict):
        stop_paid = _financial_allocation_map(stop_baseline.get("receipt"))
        stop_due = _financial_allocation_map(stop_baseline.get("due"))
        stop_moved = stop_due.pop(receipt_id, 0)
        stop_legacy_receipt_id = str(
            stop_baseline.get("dueLegacyReceiptId")
            or _financial_legacy_due_receipt_id(ad)
            or ""
        )
        if stop_legacy_receipt_id == receipt_id and stop_moved == 0:
            stop_legacy = _financial_minor(
                stop_baseline.get("dueLegacy"), "stop baseline legacy due"
            )

    refund_paid = _financial_allocation_map(ad.get("refundAllocationBaseline"))
    refund_due = _financial_allocation_map(ad.get("refundDueBaseline"))
    refund_moved = refund_due.pop(receipt_id, 0)
    baseline_changed = (stop_moved + stop_legacy + refund_moved) > 0
    if moved_minor <= 0 and not baseline_changed:
        return None

    result = dict(ad)
    fully_funded = False
    if moved_minor > 0:
        # A delivery/shop link is provenance, not money by itself. Only an
        # explicit due allocation (or legacy mirror) can become paid funding.
        next_paid = dict(paid_map)
        next_paid[receipt_id] = next_paid.get(receipt_id, 0) + moved_minor
        # Company-covered dollars are already-provided funding: without them a
        # partially covered ad could never reach fully_funded and would stay
        # not_paid forever after the customer settled their share.
        company_funded = sum(
            _financial_allocation_map(ad.get("companyFundingAllocations")).values()
        ) + _financial_ad_direct_coverage(ad)
        total_after = sum(next_paid.values()) + sum(due_map.values()) + company_funded
        target_minor = _financial_ad_effective_amount(ad)
        if total_after > target_minor:
            raise HTTPException(
                status_code=409,
                detail="Linked ad funding exceeds its authoritative amount",
            )

        result["receiptAllocations"] = _financial_rows_from_allocation_map(next_paid)
        result["dueAllocations"] = _financial_rows_from_allocation_map(due_map)
        result["dueAmountToUseUSD"] = _financial_usd(sum(due_map.values()))
        result["dueAmountToUseLYD"] = 0.0
        fully_funded = total_after == target_minor and not due_map
        if fully_funded:
            result["paymentStatus"] = "paid"
            result["isPaid"] = True
            result["collectionMethod"] = ""
            result["collectionPayments"] = []
            result["paymentMethod"] = ""
            result["linkedDeliveryReceiptId"] = ""
            result["mergedPaidAllocations"] = []
            result["hasMergedPaidFunds"] = False
        else:
            result["paymentStatus"] = "not_paid"
            result["isPaid"] = False
            result["mergedPaidAllocations"] = (
                [dict(row) for row in result["receiptAllocations"]]
                if collection_method == "driver"
                else []
            )
            result["hasMergedPaidFunds"] = (
                bool(result["receiptAllocations"])
                if collection_method == "driver"
                else False
            )
            if collection_method == "in_shop" and not due_map:
                result["receiptId"] = ""

        paid_ids = [str(row["receiptId"]) for row in result["receiptAllocations"]]
        result["receiptIds"] = paid_ids
        result["fundingReceiptId"] = paid_ids[0] if paid_ids else ""
        if fully_funded:
            result["receiptId"] = paid_ids[0] if paid_ids else ""

    # Frozen reconciliation/refund baselines move even if the live allocation
    # is currently zero (stopped-at-zero or fully refunded). Otherwise a later
    # re-stop/refund undo would resurrect unpaid debt against a paid receipt.
    if isinstance(stop_baseline, dict) and (stop_moved or stop_legacy):
        stop_paid[receipt_id] = (
            stop_paid.get(receipt_id, 0) + stop_moved + stop_legacy
        )
        next_baseline = dict(stop_baseline)
        next_baseline["receipt"] = _financial_rows_from_allocation_map(stop_paid)
        next_baseline["due"] = _financial_rows_from_allocation_map(stop_due)
        next_baseline["dueLegacy"] = 0.0
        next_baseline["dueLegacyReceiptId"] = ""
        if (
            not stop_due
            and sum(stop_paid.values()) + company_pool_total_minor(ad)
            == _financial_minor(ad.get("amountUSD"), "ad amount")
        ):
            next_baseline["paymentStatus"] = "paid"
        next_baseline["merged"] = (
            [dict(row) for row in next_baseline["receipt"]]
            if str(next_baseline.get("paymentStatus") or "") != "paid"
            and _financial_ad_payment_status(result) == "not_paid"
            and str(result.get("collectionMethod") or "") == "driver"
            else []
        )
        result["stopAllocationBaseline"] = next_baseline

    if refund_moved:
        refund_paid[receipt_id] = refund_paid.get(receipt_id, 0) + refund_moved
        result["refundAllocationBaseline"] = _financial_rows_from_allocation_map(refund_paid)
        result["refundDueBaseline"] = _financial_rows_from_allocation_map(refund_due)
        if (
            not refund_due
            and sum(refund_paid.values()) + company_pool_total_minor(ad)
            == _financial_minor(
                ad.get("preRefundSpentUSD") if ad.get("preRefundSpentUSD") is not None else ad.get("amountUSD"),
                "pre-refund ad amount",
            )
        ):
            result["refundBaselinePaymentStatus"] = "paid"

    # A stopped/refunded row can have no live due allocation while its frozen
    # baseline carried the promise we just converted. If its live paid rows
    # already cover the effective current spend (including a zero-spend stop
    # or full refund), its current badge must become Paid now—not only after a
    # later re-stop/refund undo.
    live_paid = _financial_allocation_map(result.get("receiptAllocations"))
    live_due = _financial_allocation_map(result.get("dueAllocations"))
    live_target = _financial_ad_effective_amount(result)
    if baseline_changed and not live_due and sum(live_paid.values()) + company_pool_total_minor(result) == live_target:
        result["paymentStatus"] = "paid"
        result["isPaid"] = True
        result["collectionMethod"] = ""
        result["collectionPayments"] = []
        result["paymentMethod"] = ""
        result["linkedDeliveryReceiptId"] = ""
        result["mergedPaidAllocations"] = []
        result["hasMergedPaidFunds"] = False
        paid_rows = _financial_rows_from_allocation_map(live_paid)
        paid_ids = [str(row["receiptId"]) for row in paid_rows]
        result["receiptAllocations"] = paid_rows
        result["receiptIds"] = paid_ids
        result["fundingReceiptId"] = paid_ids[0] if paid_ids else ""
        result["receiptId"] = paid_ids[0] if paid_ids else receipt_id
        result["dueAmountToUseUSD"] = 0.0
        result["dueAmountToUseLYD"] = 0.0

    result["settledReceiptId"] = receipt_id
    result["receiptSettledAt"] = _iso_utc()
    result["receiptSettledBy"] = actor_id
    result["lastUpdated"] = _iso_utc()
    _financial_drop_orphaned_lyd_twin(ad, result)  # u1#3: the baseline share a live LYD twin mirrored is paid now
    _financial_note_lyd_figure_cleared(ad, result, "receipt_paid")  # u1#3: whichever line cleared a twin, the history keeps it
    return result


def _financial_prepare_paid_receipt_ad_updates(
    conn: Any,
    receipt_id: str,
    receipt: dict[str, Any],
    ad_rows: list[Any],
    *,
    actor_id: str,
    postgres: bool,
) -> list[tuple[Any, dict[str, Any]]]:
    """Lock, plan and validate every linked ad before the first write."""
    customer_id = str(receipt.get("customerId") or "")
    discovered: list[Any] = []
    for row in ad_rows:
        ad = _financial_row_data(row)
        due_link = _financial_ad_due_usage(ad, receipt_id) > 0
        legacy_shop_due = 0
        if (
            _financial_ad_payment_status(ad) == "not_paid"
            and str(ad.get("collectionMethod") or "") == "in_shop"
            and str(ad.get("receiptId") or "") == receipt_id
        ):
            legacy_shop_due = _financial_minor(
                ad.get("dueAmountToUseUSD"), "stored legacy shop due allocation"
            )
            if legacy_shop_due == 0 and ad.get("dueAmountToUseLYD"):
                # Same trusted-rate rule as the planner: never discover guessed dollars.
                legacy_shop_due = _financial_legacy_lyd_due_minor(
                    ad, "stored legacy shop due allocation"
                )
        stop_baseline = ad.get("stopAllocationBaseline")
        stop_baseline_due = 0
        if isinstance(stop_baseline, dict):
            stop_baseline_due = _financial_allocation_map(
                stop_baseline.get("due")
            ).get(receipt_id, 0)
            stop_legacy_receipt_id = str(
                stop_baseline.get("dueLegacyReceiptId")
                or _financial_legacy_due_receipt_id(ad)
                or ""
            )
            if stop_baseline_due == 0 and stop_legacy_receipt_id == receipt_id:
                stop_baseline_due = _financial_minor(
                    stop_baseline.get("dueLegacy"), "stop baseline legacy due"
                )
        refund_baseline_due = _financial_allocation_map(
            ad.get("refundDueBaseline")
        ).get(receipt_id, 0)
        if (
            due_link
            or legacy_shop_due > 0
            or stop_baseline_due > 0
            or refund_baseline_due > 0
            or _financial_rowless_driver_gap(ad, receipt_id) > 0
        ):
            discovered.append(row)

    # Capacity left for IMPLIED settlements (rowless driver links): the paid
    # pot minus transfers and every explicit commitment. Due->paid conversions
    # keep totals unchanged; only implied settlements consume this budget.
    implied_cap = _financial_due_total(receipt) - _financial_outgoing(receipt)
    for row in ad_rows:
        data = _financial_row_data(row)
        if str(data.get("recordType") or "") != "receipt":
            implied_cap -= _financial_ad_committed(data, receipt_id)

    plans: list[tuple[Any, dict[str, Any]]] = []
    planned_by_id: dict[str, dict[str, Any]] = {}
    for discovered_row in sorted(discovered, key=lambda item: str(item.get("id") or "")):
        ad_id = str(discovered_row.get("id") or "")
        ad_row = _clothes_lock_row(conn, "ads", ad_id, postgres=postgres)
        if not ad_row or bool(ad_row["deleted"]):
            continue
        ad = _financial_row_data(ad_row)
        plan = _financial_reclassify_ad_for_paid_receipt(
            ad, receipt_id, actor_id=actor_id, implied_cap=max(implied_cap, 0)
        )
        if plan is None:
            continue
        implied_cap -= max(
            _financial_allocation_map(plan.get("receiptAllocations")).get(receipt_id, 0)
            - _financial_ad_explicit_usage(ad, receipt_id),
            0,
        )
        if str(plan.get("customerId") or "") != customer_id:
            raise HTTPException(
                status_code=409,
                detail="Linked ad and receipt belong to different customers",
            )
        planned_by_id[ad_id] = plan
        plans.append((ad_row, plan))

    committed = _financial_outgoing(receipt)
    for row in ad_rows:
        ad_id = str(row.get("id") or "")
        data = planned_by_id.get(ad_id) or _financial_row_data(row)
        if str(data.get("recordType") or "") != "receipt":
            committed += _financial_ad_committed(data, receipt_id)
    if committed > _financial_due_total(receipt):
        raise HTTPException(
            status_code=409,
            detail="Paid receipt balance is insufficient for all linked ads",
        )
    return plans


def _financial_prepare_unpaid_receipt_ad_updates(
    conn: Any,
    receipt_id: str,
    receipt: dict[str, Any],
    ad_rows: list[Any],
    *,
    actor_id: str,
    actor_name: str = "",
    postgres: bool,
) -> list[tuple[Any, dict[str, Any]]]:
    """Lock, plan and validate the REVERSE settlement before the first write.

    The receipt in ``receipt`` is the post-edit (Not Paid) state. Every ad
    funded from this receipt's PAID pool moves EXACTLY this receipt's paid
    rows into its due pool — conserved to the cent, other receipts' rows
    untouched, spentUSD/amountUSD/status/refund untouched (the exact mirror
    of _financial_reclassify_ad_for_paid_receipt / the relink settle branch).
    The ads take whichever not_paid collection shape matches the receipt's
    new collection type: DRIVER (dueAllocations + linkedDeliveryReceiptId +
    mergedPaidAllocations mirroring the surviving paid rows) or IN-SHOP
    (dueAllocations + receiptId). Cases whose money history must not be
    rewritten refuse the whole conversion with an honest 409:
      * a terminal (Stopped/Canceled/Completed/Lost) or refunded linked ad,
      * an ad that already owes debt on ANOTHER receipt (both due validators
        accept exactly one linked debt receipt), and
      * a legacy rowless ad whose whole spend is charged by reference — there
        is no allocation row to migrate, so converting would strand its money.
    """
    customer_id = str(receipt.get("customerId") or "")
    status_detail = (
        receipt.get("statusDetail")
        if isinstance(receipt.get("statusDetail"), dict)
        else {}
    )
    not_paid_collection = str(
        (status_detail or {}).get("notPaidCollection") or ""
    ).strip().lower()
    is_delivery = (
        not_paid_collection == "delivery"
        or str(receipt.get("deliveryStatus") or "").strip() == "Needs Delivery"
    )
    collection_method = "driver" if is_delivery else "in_shop"

    discovered: list[Any] = []
    for row in ad_rows:
        ad = _financial_row_data(row)
        if str(ad.get("recordType") or "") == "receipt":
            continue
        if _financial_allocation_map(ad.get("receiptAllocations")).get(receipt_id, 0) > 0:
            discovered.append(row)
            continue
        if (
            not isinstance(ad.get("receiptAllocations"), list)
            and not isinstance(ad.get("dueAllocations"), list)
            and _financial_ad_committed(ad, receipt_id) > 0
        ):
            raise HTTPException(
                status_code=409,
                detail="A receipt funding a legacy pre-allocation ad must remain paid",
            )

    # The due-side validators read the linked receipt from a locked map. The
    # stored row still holds the PRE-edit (Paid) shape, so hand them the
    # post-edit state instead — same shape _financial_row_data expects.
    validation_receipts: dict[str, Any] = {
        receipt_id: {"deleted": False, "data_json": json_dumps(receipt)}
    }

    plans: list[tuple[Any, dict[str, Any]]] = []
    planned_by_id: dict[str, dict[str, Any]] = {}
    for discovered_row in sorted(discovered, key=lambda item: str(item.get("id") or "")):
        ad_id = str(discovered_row.get("id") or "")
        ad_row = _clothes_lock_row(conn, "ads", ad_id, postgres=postgres)
        if not ad_row or bool(ad_row["deleted"]):
            continue
        ad = _financial_row_data(ad_row)
        paid_map = _financial_allocation_map(ad.get("receiptAllocations"))
        moved_minor = paid_map.pop(receipt_id, 0)
        if moved_minor <= 0:
            continue
        if str(ad.get("customerId") or "") != customer_id:
            raise HTTPException(
                status_code=409,
                detail="Linked ad and receipt belong to different customers",
            )
        if str(ad.get("status") or "") in {"Stopped", "Canceled", "Completed", "Lost"} or (
            ad.get("refundType") and str(ad.get("refundType")) != "None"
        ):
            raise HTTPException(
                status_code=409,
                detail="A receipt funding a finished or refunded ad must remain paid",
            )
        refuse_unpriced_lyd_debt(ad, unsettle_receipt_id=receipt_id, receipt_row=lambda rid: _clothes_lock_row(conn, "receipts", rid, postgres=False), ad_id=ad_id)  # u1#3, names the ad
        due_map = _financial_allocation_map(ad.get("dueAllocations"))
        legacy_due_id = _financial_legacy_due_receipt_id(ad)  # an old debt kept only as the scalar mirror (no due row) is debt too
        if any(rid != receipt_id for rid in due_map) or (legacy_due_id and legacy_due_id != receipt_id and _financial_ad_due_usage(ad, legacy_due_id) > 0):
            raise HTTPException(
                status_code=409,
                detail="A receipt funding an ad that owes another receipt must remain paid",
            )
        due_map[receipt_id] = due_map.get(receipt_id, 0) + moved_minor

        plan = dict(ad)
        paid_rows = _financial_rows_from_allocation_map(paid_map)
        due_rows = _financial_rows_from_allocation_map(due_map)
        paid_ids = [str(entry["receiptId"]) for entry in paid_rows]
        plan["receiptAllocations"] = paid_rows
        plan["dueAllocations"] = due_rows
        plan["receiptIds"] = paid_ids
        plan["fundingReceiptId"] = paid_ids[0] if paid_ids else ""
        plan["dueAmountToUseUSD"] = _financial_usd(sum(due_map.values()))
        # The moved USD rows are authoritative; a stale LYD mirror would let
        # the legacy due reader double-count the debt (same rule as relink).
        plan["dueAmountToUseLYD"] = 0.0
        plan["paymentStatus"] = "not_paid"
        plan["isPaid"] = False
        plan["collectionMethod"] = collection_method
        plan["collectionPayments"] = []
        plan["paymentMethod"] = ""
        if collection_method == "driver":
            plan["mergedPaidAllocations"] = [dict(entry) for entry in paid_rows]
            plan["hasMergedPaidFunds"] = bool(paid_rows)
            plan["linkedDeliveryReceiptId"] = receipt_id
            plan["receiptId"] = receipt_id
        else:
            plan["mergedPaidAllocations"] = []
            plan["hasMergedPaidFunds"] = False
            plan["linkedDeliveryReceiptId"] = ""
            plan["receiptId"] = receipt_id
        # Same history entry shape the relink/settle primitives append, so the
        # money move stays visible in the ad's edit-history viewer.
        _history = (
            list(plan.get("editHistory"))
            if isinstance(plan.get("editHistory"), list)
            else []
        )
        _history.append(
            {
                "editedAt": datetime.now(timezone.utc)
                .isoformat()
                .replace("+00:00", "Z"),
                "editedBy": actor_name or "System",
                "changes": [
                    {"field": "Payment Status", "from": "Paid", "to": "Not Paid"}
                ],
            }
        )
        plan["editHistory"] = _history
        plan["editCount"] = len(_history)
        plan["lastUpdated"] = _iso_utc()

        # SAME per-pool validators the relink path uses for the pool that
        # changed (the due side). The surviving paid rows on OTHER receipts
        # are byte-identical to the stored state, so their capacity is
        # unchanged by construction.
        if collection_method == "driver":
            _financial_validate_due_receipt(
                due_rows,
                linked_receipt_id=receipt_id,
                customer_id=customer_id,
                locked_receipts=validation_receipts,
                ad_rows=ad_rows,
                current_ad_id=ad_id,
                require_pending=False,
            )
        else:
            _financial_validate_shop_due_receipt(
                due_rows,
                linked_receipt_id=receipt_id,
                customer_id=customer_id,
                locked_receipts=validation_receipts,
                ad_rows=ad_rows,
                current_ad_id=ad_id,
                require_unpaid=False,
            )
        planned_by_id[ad_id] = plan
        plans.append((ad_row, plan))

    # Batch conservation check, mirroring _financial_prepare_paid_receipt_ad_updates:
    # after every plan, the receipt's ONE capacity (the debt basis, since it is
    # Not Paid now) must still cover every surviving commitment.
    committed = _financial_outgoing(receipt)
    for row in ad_rows:
        ad_id = str(row.get("id") or "")
        data = planned_by_id.get(ad_id) or _financial_row_data(row)
        if str(data.get("recordType") or "") != "receipt":
            committed += _financial_ad_committed(data, receipt_id)
    if committed > _financial_due_total(receipt):
        raise HTTPException(
            status_code=409,
            detail="Receipt debt balance is insufficient for all linked ads",
        )
    return plans


def _financial_patch_receipt_atomic(
    actor: dict[str, Any],
    receipt_id_raw: str,
    updates: dict[str, Any],
    expected_last_modified: int | None,
    *,
    idempotency_key: str | None = None,
    convert_funding_to_debt: bool = False,
    completion_recorded_by: str | None = None,
    hidden_contacts: bool = False,
    auto_serial: bool = False,
    keep_collected_money: bool = False,
    _startup_bounded_ad_scan: bool = False,
    _startup_scan_result: dict[str, int] | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]], bool]:
    receipt_id = validate_entity_id(receipt_id_raw)
    actor_id = validate_entity_id(actor.get("id"))
    clean = sanitize_json(updates or {}) or {}
    delivery_workflow.refuse_unknown_status(clean)  # defence in depth: every receipt writer lands here
    validate_relationship_ids(clean, "receipt settlement data")
    clean = _normalize_receipt_number_fields(clean)
    _validate_receipt_number_fields(clean)
    validate_receipt_payment_rows(clean)
    if str(clean.get("status") or "").strip().lower() == "destroyed":
        clean["status"] = "Destroyed"  # case variants must hit the same guards
    if set(clean) & (RECEIPT_TRANSFER_FIELDS - {"receiptType"}):
        raise HTTPException(status_code=405, detail="Receipt transfer fields are server-controlled")
    idem = sanitize_str(str(idempotency_key or ""), 120)
    _hash_payload: dict[str, Any] = {
        "receiptId": receipt_id,
        "expectedLastModified": expected_last_modified,
        "data": clean,
    }
    # Only stamped when set so pre-existing settle markers keep replaying with
    # their original hashes.
    if convert_funding_to_debt:
        _hash_payload["convertFundingToDebt"] = True
    request_hash = _financial_request_hash(_hash_payload)
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    receipt_number_guard = nullcontext() if postgres else _SQLITE_RECEIPT_NUMBER_LOCK
    financial_guard = nullcontext() if postgres else _SQLITE_FINANCIAL_LOCK
    with receipt_number_guard, financial_guard:
        with db_conn() as conn:
            if idem:
                _lock_idempotency_key(
                    conn, idem, postgres=postgres, namespace="receiptSettlement"
                )
                prior = _financial_check_marker(
                    _financial_get_marker(
                        conn,
                        RECEIPT_SETTLEMENT_MUTATION_COLLECTION,
                        "receiptSettlement",
                        idem,
                    ),
                    actor_id,
                    request_hash,
                )
                if prior:
                    receipt_result = _financial_entity_result(
                        conn, "receipts", str(prior.get("receiptId") or receipt_id)
                    )
                    ad_results = [
                        _financial_entity_result(conn, "ads", str(ad_id))
                        for ad_id in prior.get("updatedAdIds", [])
                    ]
                    return receipt_result, ad_results, True
            row = _clothes_lock_row(conn, "receipts", receipt_id, postgres=postgres)
            if not row or bool(row["deleted"]):
                raise HTTPException(status_code=404, detail="Receipt not found")
            if expected_last_modified is not None and int(row["last_modified"]) != int(expected_last_modified):
                raise HTTPException(status_code=409, detail="Conflict: receipt has changed")
            old = _financial_row_data(row)
            if hidden_contacts and "editHistory" in clean:  # its contact rows reached this writer as '—'
                clean["editHistory"] = keep_stored_edit_history(old.get("editHistory"), clean["editHistory"])
                if "editCount" in clean:
                    clean["editCount"] = len(clean["editHistory"])
            protect_company_coverage_fields("receipts", clean, old)
            # A DESTROYED receipt is a locked number: no edit may revive it
            # (only deleting frees the number) and no live receipt may become one.
            if str(old.get("status") or "") == "Destroyed":
                raise HTTPException(status_code=409, detail="A destroyed receipt is locked; delete its record to free the number")
            if str(clean.get("status") or "") == "Destroyed":
                raise HTTPException(status_code=400, detail="A receipt cannot become destroyed; record the torn paper as a new destroyed receipt")
            _financial_normalize_receipt_paid_pair(old, clean)  # first: {isPaid: true} alone becomes status Paid, and the reopen guard below must see that
            if str(clean.get("status") or "") in {"Not Paid", "Paid"} and _covered_closed_receipt_reopened(old, clean.get("status")):
                raise HTTPException(status_code=409, detail="A canceled receipt the company already covered cannot be reopened; record a new receipt")
            if keep_collected_money:  # the generic PATCH only: completion, settle and unsettle own this money
                _keep_delivered_collected_money(old, clean)
            if convert_funding_to_debt:
                # Explicit paid -> not_paid conversion (the exact REVERSE of the
                # settle cascade). Refuse the cases whose money history must not
                # be rewritten BEFORE any planning:
                #   * a TRANSFER_IN receipt or one with outgoing transfers —
                #     transfer chains must stay paid-backed, and
                #   * a receipt that is not actually paid — there is no paid
                #     funding to convert.
                if str(old.get("receiptType") or "") == "TRANSFER_IN" or old.get(
                    "transferFromReceiptId"
                ):
                    raise HTTPException(
                        status_code=409,
                        detail="A transferred-in receipt must remain paid",
                    )
                if _financial_outgoing(old) > 0:
                    raise HTTPException(
                        status_code=409,
                        detail="A receipt with outgoing transfers must remain paid",
                    )
                if not (
                    str(old.get("status") or "") == "Paid" or old.get("isPaid") is True
                ):
                    raise HTTPException(
                        status_code=409,
                        detail="Only a paid receipt can convert its funding to customer debt",
                    )
            if "receiptType" in clean:
                requested_type = str(clean.get("receiptType") or "")
                old_type = str(old.get("receiptType") or "")
                if old_type == "TRANSFER_IN" or requested_type != old_type:
                    raise HTTPException(status_code=405, detail="Receipt type is server-controlled")
                clean.pop("receiptType", None)
            if str(old.get("receiptType") or "") == "TRANSFER_IN" and set(clean) & RECEIPT_CAPACITY_FIELDS:
                raise HTTPException(status_code=405, detail="Transferred-in receipt money fields are immutable")
            merged = dict(old)
            # customerName is the creation-time customer stamp (mirrors
            # createdByName): a receipt PATCH must never rewrite or clear it, so
            # it stays readable for a receipts-only role. Dropping it from the
            # incoming payload keeps the stored stamp (merged starts from old);
            # the live customer name still wins on read whenever available.
            for key in ("id", "_created", "_lastModified", "_deleted", "createdBy", "createdAt", "creatorId", "customerName", "deliveryCompletionRecordedBy"):
                clean.pop(key, None)
            if completion_recorded_by: clean["deliveryCompletionRecordedBy"] = completion_recorded_by  # popped above; only the verified completion branch stamps it
            merged.update(clean)
            _enforce_explicit_paid_to_debt_conversion(
                old, merged, explicit_conversion=convert_funding_to_debt
            )
            merged, _ = _canonicalize_unpaid_in_shop_payment_plan(
                merged, source="update", now_iso=_iso_utc()
            )
            assert_financial_period_open("receipts", old, conn=conn)
            assert_financial_period_open("receipts", merged, conn=conn)
            merged_status = str(merged.get("status") or "")
            if merged_status == "Paid":
                merged["isPaid"] = True
            elif merged_status == "Not Paid":
                merged["isPaid"] = False
            if convert_funding_to_debt and (
                merged_status != "Not Paid" or merged.get("isPaid") is not False
            ):
                raise HTTPException(
                    status_code=400,
                    detail="Receipt debt conversion must set the receipt Not Paid",
                )
            if auto_serial:  # the generic PATCH: a newly asked, taken auto number gets the next free one
                _issue_free_auto_serial_conn(conn, receipt_id, merged, old, postgres=postgres)
            _validate_receipt_number_change_conn(
                conn,
                receipt_id,
                old,
                merged,
                postgres=postgres,
            )
            ad_rows = (
                _financial_active_rows_for_receipt_bounded(conn, receipt_id)
                if _startup_bounded_ad_scan
                else _financial_active_rows(conn, "ads")
            )
            # Delivery completion money is authoritative only here, after the
            # receipt row is locked and after taking the current ad snapshot.
            # In particular, a historical zero-value D receipt may derive its
            # cash target from linked unpaid Driver ads, but that target never
            # enters _financial_due_total before collection.
            _truth_allowed = ("amountCollectedFromCustomer" in clean or bool(completion_recorded_by)) and not (
                _receipt_paid_before_completion(old))  # the route's money-withholding rule; a bare "Delivered" flip zeroed Paid receipts
            if _truth_allowed:
                _financial_apply_delivery_completion_truth(receipt_id, old, merged, ad_rows)
            _apply_coverage_settlement_truth(old, merged, due_total=_financial_due_total, delivery_truth_allowed=_truth_allowed,
                                             old_rows_minor=_receipt_payments_credit_minor(old.get("payments")),
                                             new_rows_minor=_receipt_payments_credit_minor(merged.get("payments")))
            if _covered_closed_receipt_reopened(old, merged.get("status")):  # the completion truth set the status itself
                raise HTTPException(status_code=409, detail="A canceled receipt the company already covered cannot be reopened; record a new receipt")
            canceled_due_source = (
                (
                    str(merged.get("deliveryStatus") or "") == "Canceled"
                    and str(old.get("deliveryStatus") or "") != "Canceled"
                )
                or (
                    str(merged.get("status") or "") in {"Canceled", "Lost"}
                    and str(old.get("status") or "") not in {"Canceled", "Lost"}
                )
            )
            if canceled_due_source:
                _financial_release_canceled_due(
                    conn, receipt_id, ad_rows, postgres=postgres, actor=actor
                )
                ad_rows = _financial_active_rows(conn, "ads")
            # Use the canonical commitment reader, not the broad historical UI
            # usage fallback.  A rowless Not-Paid driver/shop ad may reference
            # this receipt solely for collection provenance; charging its whole
            # budget here falsely blocks settlement even when its due mirror is
            # zero.  Positive legacy due mirrors remain commitments through
            # _financial_ad_due_usage.
            general_used = _financial_committed_usage(ad_rows, receipt_id)
            due_used = _financial_usage(ad_rows, receipt_id, due=True)
            # Company-covered rows are neither paid-pool nor due-pool customer
            # funding: they may sit on a Not Paid receipt without forcing it
            # to stay Paid. Only real customer paid-pool money is "primary".
            company_used = sum(
                _financial_ad_company_usage(_financial_row_data(row), receipt_id)
                for row in ad_rows
                if str(_financial_row_data(row).get("recordType") or "") != "receipt"
            )
            primary_used = max(general_used - due_used - company_used, 0)
            outgoing = _financial_outgoing(old)
            # ONE capacity, same function the readers use: amountUSD once collected, else the
            # debt the driver will collect (_financial_due_total). Measuring commitments
            # against the raw amountUSD instead used the *collected cash* as the cap on a
            # still-uncollected delivery receipt — so an underpaid completion (amountUSD drops
            # to the low collected amount while the debt-backed due credit is still fully
            # committed) and every later benign PATCH on it (office handover, corrections)
            # 409'd, stranding the receipt. The debt basis keeps the committed credit backed;
            # the shortfall lives only as remainingDue and is never spendable.
            capacity = _financial_due_total(merged)
            if capacity < general_used + outgoing:
                raise HTTPException(status_code=409, detail="Receipt amount is below committed ads and transfers")
            if capacity < due_used:
                raise HTTPException(status_code=409, detail="Receipt due amount is below committed ads")
            # The debt conversion is the ONE legitimate way a funded paid
            # receipt may stop being paid: its paid ad funding migrates into
            # the ads' due pool in this same transaction (planned below).
            # Outgoing transfers were already refused above, so the guard only
            # steps aside for the funding it is about to migrate.
            if (
                (primary_used > 0 or outgoing > 0)
                and not _financial_receipt_transferable(merged)
                and not convert_funding_to_debt
            ):
                raise HTTPException(status_code=409, detail="A funded or transferred receipt must remain paid")
            old_is_paid = str(old.get("status") or "") == "Paid" or old.get("isPaid") is True
            new_is_paid = str(merged.get("status") or "") == "Paid" or merged.get("isPaid") is True
            # SECURITY: a receipt that holds (or is about to hold) spendable credit
            # must never be reassigned to another customer by a plain edit — that
            # would silently move the business's liability and let an accomplice
            # customer spend a victim's stored credit, bypassing the dedicated,
            # more-guarded /api/receipts/transfers flow. Correcting the customer is
            # still allowed on an unpaid receipt that carries no credit.
            if str(merged.get("customerId") or "") != str(old.get("customerId") or "") and (
                general_used > 0 or outgoing > 0 or old_is_paid or new_is_paid
            ):
                raise HTTPException(
                    status_code=409,
                    detail="Reassign a paid receipt's customer through the receipt transfer endpoint",
                )
            # SECURITY: a settled receipt's spendable capacity is fixed. Raising
            # amountUSD/amountLocal/exchangeRate on an already-Paid receipt through a
            # BARE edit would mint credit the customer never paid. Legitimate
            # over-collection is a Not Paid -> Paid delivery completion (old is not
            # yet Paid here), and lowering below committed usage is already blocked
            # above. One upward path IS legitimate: the split-payments editor
            # recording the real collected money — every credit cent is then
            # backed by an itemized payment line, so nothing is minted. Allow the
            # raise only when the new amount is fully covered by the recorded
            # payment breakdown (same per-line ceiling rounding as the client,
            # plus its one "house cent" snap on fractional totals).
            if old_is_paid and _financial_due_total(merged) > _financial_due_total(old):
                backed_minor = _receipt_payments_credit_minor(merged.get("payments"))
                amount_minor = _financial_minor(merged.get("amountUSD"), "receipt amount")
                if backed_minor is None or amount_minor > backed_minor + 1:
                    raise HTTPException(
                        status_code=409,
                        detail="A settled receipt's amount cannot be increased by editing",
                    )
            ad_plans: list[tuple[Any, dict[str, Any]]] = []
            if _financial_receipt_transferable(merged):
                ad_plans = _financial_prepare_paid_receipt_ad_updates(
                    conn,
                    receipt_id,
                    merged,
                    ad_rows,
                    actor_id=actor_id,
                    postgres=postgres,
                )
            elif convert_funding_to_debt:
                ad_plans = _financial_prepare_unpaid_receipt_ad_updates(
                    conn,
                    receipt_id,
                    merged,
                    ad_rows,
                    actor_id=actor_id,
                    actor_name=sanitize_str(str(actor.get("name") or ""), 120),
                    postgres=postgres,
                )

            if _startup_scan_result is not None:
                # Measure the exact locked rows used by this atomic plan. This
                # preserves the old backfill's "healed only if the gap fell"
                # result without two race-prone whole-table rescans.
                gap_before = 0
                gap_after = 0
                for ad_row, ad_plan in ad_plans:
                    old_ad = _financial_row_data(ad_row)
                    gap_before += _financial_rowless_driver_gap(old_ad, receipt_id)
                    gap_after += _financial_rowless_driver_gap(ad_plan, receipt_id)
                _startup_scan_result["gapBefore"] = gap_before
                _startup_scan_result["gapAfter"] = gap_after

            for ad_row, ad_plan in ad_plans:
                assert_financial_period_open("ads", _financial_row_data(ad_row), conn=conn)
                assert_financial_period_open("ads", ad_plan, conn=conn)
            if str(merged.get("customerId") or "") != str(old.get("customerId") or ""):
                # Last lock (receipts -> ads -> customers); a label, no money moves.
                _moved_name = _lock_live_customer(conn, merged.get("customerId"), postgres=postgres)
                if _moved_name:
                    merged["customerName"] = _moved_name
            saved_receipt = _clothes_write_row(conn, row, merged)
            saved_ads = [
                _clothes_write_row(conn, ad_row, ad_plan)
                for ad_row, ad_plan in ad_plans
            ]
            if idem:
                _financial_insert_marker(
                    conn,
                    RECEIPT_SETTLEMENT_MUTATION_COLLECTION,
                    "receiptSettlement",
                    idem,
                    actor_id,
                    request_hash,
                    {
                        "receiptId": receipt_id,
                        "updatedAdIds": [item["id"] for item in saved_ads],
                    },
                )
            return saved_receipt, saved_ads, False


# Methods whose typed amount is USD; their ads-credit line converts the LYD
# value (amount*rate) back through rate2. Mirrors saveSplitPayments/saveReceipt.
_USD_BASED_PAYMENT_METHODS = {"USDT", "Bank Transfer (USD)", "Cash (USD)"}


def _receipt_payments_credit_minor(payments: Any) -> int | None:
    """Ads credit (in cents) that a receipt's itemized payments justify.

    Reimplements the client's split-payment math exactly (src/13-filters-helpers
    saveSplitPayments / src/14-forms ceilingRound): per line, R1 = amount*rate;
    credit = R1/rate2 for USD-based methods else amount/rate2, rounded UP to the
    cent (with the client's epsilon on exact-cent values). Returns None when
    there is no usable itemized breakdown — the caller then refuses an upward
    edit, because unbacked credit would be minted from nothing.
    """
    if not isinstance(payments, list) or not payments:
        return None
    total = 0
    saw_line = False
    for entry in payments:
        if not isinstance(entry, dict):
            return None
        try:
            amount = float(entry.get("amount") or 0)
            rate = float(entry.get("rate") or 0)
            rate2 = float(entry.get("rate2") or 0)
        except (TypeError, ValueError, OverflowError):
            return None
        if not all(math.isfinite(v) for v in (amount, rate, rate2)):
            return None  # "1e400" / "nan" parse but cannot be money
        if amount <= 0:
            continue
        saw_line = True
        if rate2 <= 0:
            continue
        if not MIN_EXCHANGE_RATE <= rate2 <= MAX_EXCHANGE_RATE:
            return None  # a microscopic rate2 made the credit infinite: round(inf) was a 500
        r1 = amount * rate
        base = (r1 / rate2) if str(entry.get("method") or "") in _USD_BASED_PAYMENT_METHODS else (amount / rate2)
        cents = base * 100
        if not math.isfinite(cents):
            return None
        nearest = round(cents)
        total += int(nearest) if abs(cents - nearest) < 1e-6 else int(math.ceil(cents))
    return total if saw_line else None


# Receipt-reference logic lives in server/receipt_references.py (main.py line
# cap). These wrappers keep every existing call site unchanged and supply the
# main-owned helpers the module needs.
_RECEIPT_REFERENCE_CTX = {
    "financial_active_rows": lambda conn, collection: _financial_active_rows(conn, collection),
    "financial_row_data": lambda row: _financial_row_data(row),
    "financial_receipt_ids": lambda data: _financial_receipt_ids(data),
    "clothes_lock_row": lambda conn, collection, entity_id, postgres=False: _clothes_lock_row(
        conn, collection, entity_id, postgres=postgres
    ),
}


def build_receipt_reference_index(conn: Any) -> dict[str, dict[str, str]]:
    return _build_receipt_reference_index(conn, _RECEIPT_REFERENCE_CTX)


def _financial_receipt_reference_reason(
    conn: Any,
    receipt_id: str,
    data: dict[str, Any] | None = None,
    reference_index: dict[str, dict[str, str]] | None = None,
) -> str | None:
    return _receipt_reference_reason(
        conn, _RECEIPT_REFERENCE_CTX, receipt_id, data, reference_index=reference_index
    )

def _financial_delete_receipt_atomic(receipt_id_raw: str) -> dict[str, Any]:
    receipt_id = validate_entity_id(receipt_id_raw)
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_FINANCIAL_LOCK
    with guard:
        with db_conn() as conn:
            row = _clothes_lock_row(conn, "receipts", receipt_id, postgres=postgres)
            if not row or bool(row["deleted"]):
                raise HTTPException(status_code=404, detail="Not found")
            data = _financial_row_data(row)
            assert_financial_period_open("receipts", data, conn=conn)
            reason = _financial_receipt_reference_reason(conn, receipt_id, data)
            if reason:
                raise HTTPException(status_code=409, detail=f"Receipt cannot be deleted while linked to {reason}")
            release_company_rows_for_receipt_delete(
                conn,
                receipt_id,
                ad_rows=_financial_active_rows_for_receipt_bounded(conn, receipt_id),
                lock_row=_clothes_lock_row,
                row_data=_financial_row_data,
                write_row=_clothes_write_row,
                postgres=postgres,
            )
            return _clothes_write_row(conn, row, data, deleted=True)


def _financial_delete_customer_atomic(customer_id_raw: str) -> dict[str, Any]:
    """Delete an unreferenced customer without allowing a partial cascade."""
    customer_id = validate_entity_id(customer_id_raw)
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_FINANCIAL_LOCK
    with guard:
        with db_conn() as conn:
            row = _clothes_lock_row(conn, "customers", customer_id, postgres=postgres)
            if not row or bool(row["deleted"]):
                raise HTTPException(status_code=404, detail="Not found")
            for collection in ("receipts", "ads"):
                for linked_row in _financial_active_rows(conn, collection):
                    linked = _financial_row_data(linked_row)
                    if str(linked.get("customerId") or "") == customer_id:
                        raise HTTPException(
                            status_code=409,
                            detail="Customer cannot be deleted while linked records exist",
                        )
            return _clothes_write_row(
                conn, row, _financial_row_data(row), deleted=True
            )


@app.post("/api/receipts/transfers", response_model=ReceiptTransferResponse)
def transfer_receipt_balance(
    body: ReceiptTransferRequest,
    request: Request,
    include_media: bool = True,
    user: dict[str, Any] = Depends(current_user),
):
    require_same_origin(request)
    source, target, transfer, replayed = _receipt_transfer_atomic(user, body)
    if not replayed:
        audit(
            str(user.get("id")),
            "transfer",
            "receipts",
            source["id"],
            "Transferred receipt balance",
            {"targetReceiptId": target["id"], "amountUSD": transfer.get("amountUSD")},
        )
    return ReceiptTransferResponse(
        sourceReceipt=EntityResponse(**_project_entity_media_for_user(source, user, include_media)),
        targetReceipt=EntityResponse(**_project_entity_media_for_user(target, user, include_media)),
        transfer=transfer,
        replayed=replayed,
    )


@app.post(
    "/api/receipts/{receipt_id}/settle",
    response_model=ReceiptSettlementResponse,
)
def settle_receipt_and_linked_ads(
    receipt_id: str,
    body: ReceiptSettlementRequest,
    request: Request,
    include_media: bool = True,
    user: dict[str, Any] = Depends(current_user),
):
    """Turn receipt debt into paid ad funding as one idempotent commit."""
    require_same_origin(request)
    _refuse_oversized_record(body.data)  # as create, PATCH and /api/ads/mutate: the receipt form saves every Paid receipt here
    # Delivery users must complete a temporary receipt through the generic
    # PATCH route.  That path verifies assignment, transition order, final
    # receipt number, proof photo and collected amounts before it computes any
    # payment fields.  A custom receipts.edit grant must never turn this
    # convenience endpoint into a way around that proof workflow.
    if str(user.get("role") or "").strip().lower() == "delivery":
        raise HTTPException(
            status_code=403,
            detail="Delivery users must use the verified delivery completion workflow",
        )
    existing = get_entity("receipts", validate_entity_id(receipt_id))
    if not existing or existing.get("deleted"):
        raise HTTPException(status_code=404, detail="Receipt not found")
    existing_data = existing.get("data") if isinstance(existing.get("data"), dict) else {}
    creator = (
        existing.get("createdBy")
        or existing_data.get("createdBy")
        or existing_data.get("creatorId")
    )
    if not user_has_permission(
        user, "receipts", "edit", record_creator_id=str(creator or "")
    ):
        raise HTTPException(status_code=403, detail="Forbidden")

    updates = drop_hidden_contact_writes("receipts", sanitize_json(body.data or {}) or {}, user_has_permission(user, "customers", "viewContacts"))
    require_data_url_media(COUNTED_MEDIA_FIELDS.get("receipts") or (), updates, existing_data)
    current_delivery_status = str(existing_data.get("deliveryStatus") or "").strip()
    requested_delivery_status = str(updates.get("deliveryStatus") or "").strip()
    delivery_workflow.refuse_regression(existing_data, updates, str(user.get("role") or "").lower(), active_driver=_active_delivery_user)  # same rules as PATCH
    if (
        str(existing_data.get("tempReceiptNo") or "").strip()
        and current_delivery_status != "Delivered"
        and requested_delivery_status == "Delivered"
    ):
        raise HTTPException(
            status_code=403,
            detail="Only the verified delivery completion workflow can mark this receipt delivered",
        )
    if "status" in updates and str(updates.get("status") or "") != "Paid":
        raise HTTPException(status_code=400, detail="Receipt settlement status must be Paid")
    if "isPaid" in updates and updates.get("isPaid") is not True:
        raise HTTPException(status_code=400, detail="Receipt settlement must mark isPaid true")
    updates["status"] = "Paid"
    updates["isPaid"] = True
    receipt, updated_ads, replayed = _financial_patch_receipt_atomic(
        user,
        receipt_id,
        updates,
        body.expectedLastModified,
        idempotency_key=body.idempotencyKey,
        hidden_contacts=not user_has_permission(user, "customers", "viewContacts"),
        auto_serial=True,  # the receipt form saves every Paid receipt here, not through the PATCH
    )
    if not replayed:
        audit(
            str(user.get("id") or ""),
            "settle",
            "receipts",
            receipt["id"],
            "Settled receipt and linked ads",
            {"updatedAdIds": [item["id"] for item in updated_ads]},
        )
    # Settlement is authorized by receipts.edit, but the transaction may touch
    # ads the caller is not allowed to read.  Preserve the all-or-nothing money
    # update while applying the normal ads.view / ads.viewOwn scope to the
    # response so this endpoint cannot become an ad-record disclosure channel.
    visible_ads: list[dict[str, Any]] = []
    for item in updated_ads:
        item_data = item.get("data") if isinstance(item.get("data"), dict) else {}
        item_creator = (
            item.get("createdBy")
            or item_data.get("createdBy")
            or item_data.get("creatorId")
        )
        if user_has_permission(user, "ads", "view") or user_has_permission(
            user,
            "ads",
            "view",
            record_creator_id=str(item_creator or ""),
        ):
            visible_ads.append(item)
    return ReceiptSettlementResponse(
        receipt=EntityResponse(
            **_project_entity_media_for_user(receipt, user, include_media)
        ),
        updatedAds=[
            EntityResponse(**_project_entity_media_for_user(item, user, include_media))
            for item in visible_ads
        ],
        replayed=replayed,
    )


@app.post(
    "/api/receipts/{receipt_id}/unsettle",
    response_model=ReceiptSettlementResponse,
)
def unsettle_receipt_and_linked_ads(
    receipt_id: str,
    body: ReceiptSettlementRequest,
    request: Request,
    include_media: bool = True,
    user: dict[str, Any] = Depends(current_user),
):
    """Turn a funded PAID receipt back into customer debt in one idempotent
    commit — the exact reverse of the settle cascade. Each linked ad's paid
    rows for THIS receipt move into its due pool, conserved to the cent."""
    require_same_origin(request)
    _refuse_oversized_record(body.data)  # same size limit as /settle and every other record writer
    # Mirrors the settle endpoint's rule: a delivery-role grant must never
    # reclassify money. Drivers only complete deliveries through the verified
    # PATCH workflow.
    if str(user.get("role") or "").strip().lower() == "delivery":
        raise HTTPException(
            status_code=403,
            detail="Delivery users cannot convert receipts to customer debt",
        )
    existing = get_entity("receipts", validate_entity_id(receipt_id))
    if not existing or existing.get("deleted"):
        raise HTTPException(status_code=404, detail="Receipt not found")
    existing_data = existing.get("data") if isinstance(existing.get("data"), dict) else {}
    creator = (
        existing.get("createdBy")
        or existing_data.get("createdBy")
        or existing_data.get("creatorId")
    )
    if not user_has_permission(
        user, "receipts", "edit", record_creator_id=str(creator or "")
    ):
        raise HTTPException(status_code=403, detail="Forbidden")

    updates = drop_hidden_contact_writes("receipts", sanitize_json(body.data or {}) or {}, user_has_permission(user, "customers", "viewContacts"))
    require_data_url_media(COUNTED_MEDIA_FIELDS.get("receipts") or (), updates, existing_data)
    if "status" in updates and str(updates.get("status") or "") != "Not Paid":
        raise HTTPException(
            status_code=400, detail="Receipt debt conversion status must be Not Paid"
        )
    if "isPaid" in updates and updates.get("isPaid") is not False:
        raise HTTPException(
            status_code=400, detail="Receipt debt conversion must mark isPaid false"
        )
    if str(updates.get("deliveryStatus") or "").strip() == "Delivered" and str(existing_data.get("deliveryStatus") or "").strip() != "Delivered":  # a finished job's echo is no transition
        raise HTTPException(
            status_code=400,
            detail="Receipt debt conversion cannot mark a delivery completed",
        )
    updates["status"] = "Not Paid"
    updates["isPaid"] = False
    # The delivery rules of PATCH and /settle, for EVERY unsettle. They used to run only inside the
    # delivery-debt branch below, so a request naming another collection ("office") and a status
    # other than Needs Delivery reopened a finished job and handed it to any user id.
    delivery_workflow.refuse_regression(existing_data, updates, str(user.get("role") or "").lower(),
                                        active_driver=lambda uid: _active_delivery_user(uid) or _get_user_by_id_any(uid) is None)
    # A delivery-debt conversion produces a REAL pending delivery receipt, so
    # mirror the create path's provisioning: a driver must be assigned and the
    # receipt needs its temporary D-number. The number is derived stably (the
    # stored one wins once assigned) so an idempotent response-loss retry
    # replays instead of hashing differently.
    _status_detail = (
        updates.get("statusDetail")
        if isinstance(updates.get("statusDetail"), dict)
        else (
            existing_data.get("statusDetail")
            if isinstance(existing_data.get("statusDetail"), dict)
            else {}
        )
    )
    _not_paid_collection = str(
        (_status_detail or {}).get("notPaidCollection") or ""
    ).strip().lower()
    _delivery_status = str(
        updates.get("deliveryStatus")
        if updates.get("deliveryStatus") is not None
        else existing_data.get("deliveryStatus") or ""
    ).strip()
    if _not_paid_collection == "delivery" or _delivery_status == "Needs Delivery":
        _person = str(
            updates.get("deliveryPersonId")
            if updates.get("deliveryPersonId") is not None
            else existing_data.get("deliveryPersonId") or ""
        ).strip()
        if not _person:
            raise HTTPException(
                status_code=400,
                detail="deliveryPersonId is required for delivery receipts",
            )
        # A known user (a soft-deleted account too) must be an active driver; only an id the users table never knew (legacy rows) passes as before.
        delivery_workflow.refuse_regression(existing_data, {**updates, "deliveryPersonId": _person}, str(user.get("role") or "").lower(),
                                            active_driver=lambda uid: _active_delivery_user(uid) or _get_user_by_id_any(uid) is None)
        _temp_no = _canonical_receipt_number(
            updates.get("tempReceiptNo")
        ) or _canonical_receipt_number(existing_data.get("tempReceiptNo"))
        updates["tempReceiptNo"] = _temp_no or _next_temp_delivery_receipt_no(
            str(user.get("id") or "system")
        )
    receipt, updated_ads, replayed = _financial_patch_receipt_atomic(
        user,
        receipt_id,
        updates,
        body.expectedLastModified,
        idempotency_key=body.idempotencyKey,
        convert_funding_to_debt=True,
        hidden_contacts=not user_has_permission(user, "customers", "viewContacts"),
    )
    if not replayed:
        audit(
            str(user.get("id") or ""),
            "unsettle",
            "receipts",
            receipt["id"],
            "Converted paid receipt funding to customer debt",
            {"updatedAdIds": [item["id"] for item in updated_ads]},
        )
    # Same ads.view / ads.viewOwn response scoping as the settle endpoint.
    visible_ads: list[dict[str, Any]] = []
    for item in updated_ads:
        item_data = item.get("data") if isinstance(item.get("data"), dict) else {}
        item_creator = (
            item.get("createdBy")
            or item_data.get("createdBy")
            or item_data.get("creatorId")
        )
        if user_has_permission(user, "ads", "view") or user_has_permission(
            user,
            "ads",
            "view",
            record_creator_id=str(item_creator or ""),
        ):
            visible_ads.append(item)
    return ReceiptSettlementResponse(
        receipt=EntityResponse(
            **_project_entity_media_for_user(receipt, user, include_media)
        ),
        updatedAds=[
            EntityResponse(**_project_entity_media_for_user(item, user, include_media))
            for item in visible_ads
        ],
        replayed=replayed,
    )


@app.post("/api/ads/mutate", response_model=AdMutationResponse)
def mutate_ad_funding(
    body: AdMutationRequest,
    request: Request,
    include_media: bool = True,
    user: dict[str, Any] = Depends(current_user),
):
    require_same_origin(request)
    _refuse_oversized_record(body.data)
    _stored_ad = get_entity("ads", str(body.adId)) if body.action == "update" else None
    _refuse_unseen_customer_reference(user, "ads", body.data, ((_stored_ad or {}).get("data") or {}))
    ad, updated_receipt_ids, replayed = _ad_mutation_atomic(user, body)
    updated_receipts: list[EntityResponse] = []
    for receipt_id in updated_receipt_ids:
        receipt = get_entity("receipts", str(receipt_id))
        if receipt is None or bool(receipt.get("deleted")):
            raise HTTPException(
                status_code=409,
                detail="Updated unpaid receipt is missing",
            )
        if not can_read_related_receipt(receipt, user, user_has_permission):
            continue
        updated_receipts.append(
            EntityResponse(
                **_project_entity_media_for_user(receipt, user, include_media)
            )
        )
    if not replayed:
        audit(
            str(user.get("id")), body.action, "ads", ad["id"], f"Ad {body.action}", {}
        )
    return AdMutationResponse(
        ad=EntityResponse(**_project_entity_media_for_user(ad, user, include_media)),
        updatedReceipts=updated_receipts,
        replayed=replayed,
    )


@app.post("/api/ads/{ad_id}/stop", response_model=AdStopResponse)
def stop_ad_atomic(
    ad_id: str,
    body: AdStopRequest,
    request: Request,
    include_media: bool = True,
    user: dict[str, Any] = Depends(current_user),
):
    require_same_origin(request)
    ad, updated_receipts, replayed = _ad_stop_atomic(user, ad_id, body)
    if not replayed:
        saved_data = ad.get("data") if isinstance(ad.get("data"), dict) else {}
        saved_spent = _financial_minor(saved_data.get("spentUSD"), "saved ad spend")
        saved_amount = _financial_minor(saved_data.get("amountUSD"), "saved ad amount")
        audit(
            str(user.get("id")),
            "stop",
            "ads",
            ad["id"],
            "Reconciled ad spend",
            {
                "spentUSD": _financial_usd(saved_spent),
                "remainingUSD": _financial_usd(max(saved_amount - saved_spent, 0)),
                "customerInformed": saved_data.get("remainingCustomerInformed") is True,
                **final_spend_audit_metadata(saved_data),
            },
        )
    return AdStopResponse(
        ad=EntityResponse(**_project_entity_media_for_user(ad, user, include_media)),
        updatedReceipts=[
            EntityResponse(**_project_entity_media_for_user(receipt, user, include_media))
            for receipt in updated_receipts if can_read_related_receipt(receipt, user, user_has_permission)
        ],
        replayed=replayed,
    )


@app.post(
    "/api/clothes/shipments/mutate",
    response_model=ClothesShipmentMutationResponse,
)
def mutate_clothes_shipment(
    body: ClothesShipmentMutationRequest,
    request: Request,
    user: dict[str, Any] = Depends(current_user),
):
    require_same_origin(request)
    _require_clothes_subscription(user)
    shipment, updated_products, replayed = _clothes_shipment_mutation_atomic(
        user,
        action=body.action,
        idempotency_key=body.idempotencyKey,
        shipment_id=body.shipmentId,
        expected_last_modified=body.expectedLastModified,
        status=body.status,
    )
    if not replayed:
        audit(
            str(user.get("id")),
            body.action,
            "clothesShipments",
            shipment["id"],
            f"Clothes shipment {body.action}",
            {"updatedProducts": [product["id"] for product in updated_products]},
        )
    return ClothesShipmentMutationResponse(
        shipment=EntityResponse(**shipment),
        updatedProducts=[EntityResponse(**product) for product in updated_products],
        replayed=replayed,
    )


@app.post("/api/wallet/transfers", response_model=EntityResponse)
def create_wallet_transfer(
    body: WalletTransferRequest,
    request: Request,
    user: dict[str, Any] = Depends(current_user),
):
    require_same_origin(request)
    saved, created = _wallet_transfer_atomic(
        user,
        to_user_id=body.toUserId,
        amount_minor=body.amountMinor,
        currency=body.currency,
        idempotency_key=body.idempotencyKey,
        memo=body.memo,
    )
    if created:
        audit(str(user.get("id")), "create", "walletTransactions", saved["id"], "Created wallet transfer",
              {k: (saved.get("data") or {}).get(k) for k in ("amountMinor", "currency", "fromUserId", "toUserId", "memo")})
    return EntityResponse(**_project_entity_media_for_user(saved, user))  # P1-05: staff stamps reach staff only


@app.post("/api/wallet/top-ups", response_model=EntityResponse)
def create_wallet_top_up(
    body: WalletTopUpRequest,
    request: Request,
    admin: dict[str, Any] = Depends(require_admin),
):
    require_same_origin(request)
    saved, created = _wallet_top_up_atomic(
        admin,
        user_id=body.userId,
        amount_minor=body.amountMinor,
        currency=body.currency,
        idempotency_key=body.idempotencyKey,
        memo=body.memo,
    )
    if created:
        audit(str(admin.get("id")), "create", "walletTransactions", saved["id"], "Created wallet top-up",
              {k: (saved.get("data") or {}).get(k) for k in ("amountMinor", "currency", "toUserId", "memo")})
    return EntityResponse(**saved)


@app.post("/api/wallet/reversals", response_model=EntityResponse)
def create_wallet_reversal(
    body: WalletReversalRequest,
    request: Request,
    admin: dict[str, Any] = Depends(require_admin),
):
    require_same_origin(request)
    saved, created = _wallet_reversal_atomic(admin, body.transactionId, body.memo)
    if created:
        audit(str(admin.get("id")), "create", "walletTransactions", saved["id"], "Created wallet reversal",
              {k: (saved.get("data") or {}).get(k) for k in ("amountMinor", "currency", "fromUserId", "toUserId", "referenceId")})
    return EntityResponse(**saved)


@app.post("/api/subscriptions/purchase", response_model=EntityResponse)
def purchase_subscription(
    body: SubscriptionPurchaseRequest,
    request: Request,
    user: dict[str, Any] = Depends(current_user),
):
    require_same_origin(request)
    saved, created, payment = _subscription_purchase_atomic(
        user,
        service_id=body.serviceId,
        idempotency_key=body.idempotencyKey,
        user_id=body.userId,
    )
    if created:
        audit(
            str(user.get("id")),
            "create",
            "serviceSubscriptions",
            saved["id"],
            f"Purchased subscription {body.serviceId}",
            {"paymentTxId": payment.get("id") if payment else None},
        )
    return EntityResponse(**_project_entity_media_for_user(saved, user))  # P1-05: a replay may return a period staff bought


def _owns_personal_record(collection: str, data: dict[str, Any] | None, uid: str) -> bool:
    d = data or {}
    if collection == "walletTransactions":
        return str(d.get("fromUserId") or "") == uid or str(d.get("toUserId") or "") == uid
    return str(d.get("userId") or "") == uid


# Fields a PATCH may touch under the deliveries.* permissions (office staff
# managing the delivery workflow on ads/receipts without full edit rights).
_DELIVERY_WORKFLOW_FIELDS = delivery_workflow.WORKFLOW_FIELDS

# Descriptive fields a receipts PATCH may touch under receipts.markCollected
# (the client offers a standalone "Mark Collected" capability). These record
# HOW MUCH was collected; they never touch status/isPaid/amountUSD/amountLocal,
# so this bypass cannot fabricate money — it only authorizes recording/undoing a
# collection, mirroring how deliveries.* authorizes the delivery-workflow fields.
_RECEIPT_COLLECTION_FIELDS = {
    "collected", "collectedAmount", "collectedPayments",
    "collectedMatchesReceipt", "collectedAt", "collectedBy", "_lastModified",
}

_DELIVERY_PAYMENT_FIELDS = {
    "isPaid", "status", "collectionDate", "paymentResult", "overpaidAmount",
    "remainingDue", "feeDifferenceStatus", "feeDiff", "debtAmountLocal",
    "debtAmountUSD", "amountLocal", "amountUSD", "amountCollectedFromCustomer",
    "actualDeliveryFeeCollected", "deliveryFeeCollected", "deliveryFeePaidBy",
    "finalReceiptNo", "serialNumber", "receiptImage", "photos",
}

# Who paid the delivery fee. 'customer' is the historical/implicit default;
# 'shop' means the owner covered it (free delivery / paid from shop cash) and
# the fee is a tracked loss. The fee itself stays LYD-only and NEVER feeds the
# receipt's amountUSD / ads-credit math.
_DELIVERY_FEE_PAYERS = {"customer", "shop"}

_DELIVERY_TRANSITIONS = delivery_workflow.TRANSITIONS


def _active_delivery_user(user_id: Any) -> bool:
    uid = sanitize_str(str(user_id or ""))[:80]
    if not uid:
        return False
    with db_conn() as conn:
        row = conn.execute(
            text("SELECT id FROM users WHERE id=:id AND lower(role)='delivery' AND deleted=false LIMIT 1"),
            {"id": uid},
        ).first()
    return row is not None


def _delivery_patch_allowed(user: dict[str, Any], existing: dict[str, Any], updates: dict[str, Any]) -> bool:
    """Allow a PATCH that touches ONLY delivery-workflow fields when the caller
    holds the matching deliveries.* grants (rules: delivery_workflow.py)."""
    return delivery_workflow.patch_allowed(
        existing, updates,
        has=lambda action: user_has_permission(user, "deliveries", action),
        active_driver=_active_delivery_user,
    )


SYNC_WATERMARK_COLLECTIONS = (
    "ads",
    "receipts",
    "customers",
    "pages",
    "exchangeRateHistory",
    "clothesProducts",
    "clothesShipments",
    "clothesOrders",
    "clothesSettings",
    "walletTransactions",
    "serviceSubscriptions",
    AD_CAMPAIGN_COLLECTION,
    # Admin-only configuration and USD cost ledger.
    "appSettings",
    "dollarPurchases",
)
def _customer_merge_request_hash(actor_id: str, body: CustomerMergeRequest) -> str:
    payload = {
        "actorId": actor_id,
        "keepCustomerId": body.keepCustomerId,
        "duplicateCustomerId": body.duplicateCustomerId,
        "expectedKeepLastModified": body.expectedKeepLastModified,
        "expectedDuplicateLastModified": body.expectedDuplicateLastModified,
    }
    return hashlib.sha256(
        json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def _customer_merge_marker_id(idempotency_key: str) -> str:
    digest = hashlib.sha256(f"customerMerge\0{idempotency_key}".encode("utf-8")).hexdigest()
    return f"customer_merge_{digest[:48]}"


def _customer_merge_row(conn: Any, collection: str, entity_id: str) -> Any:
    return conn.execute(
        text(
            "SELECT type,id,data_json,deleted,created_at,created_by,last_modified "
            "FROM entities WHERE type=:type AND id=:id LIMIT 1"
        ),
        {"type": collection, "id": entity_id},
    ).mappings().first()


def _customer_merge_replay(conn: Any, marker_data: dict[str, Any]) -> dict[str, Any]:
    def load(collection: str, entity_id: str) -> dict[str, Any]:
        row = _customer_merge_row(conn, collection, entity_id)
        if not row:
            raise HTTPException(status_code=409, detail="Stored customer merge result is incomplete")
        return _entity_from_db_row(row)

    keep_id = str(marker_data.get("keepCustomerId") or "")
    duplicate_id = str(marker_data.get("duplicateCustomerId") or "")
    return {
        "customer": load("customers", keep_id),
        "updatedPages": [load("pages", str(value)) for value in marker_data.get("updatedPageIds", [])],
        "updatedReceipts": [load("receipts", str(value)) for value in marker_data.get("updatedReceiptIds", [])],
        "updatedAds": [load("ads", str(value)) for value in marker_data.get("updatedAdIds", [])],
        "duplicate": load("customers", duplicate_id),
        "replayed": True,
    }


def _stable_union_values(first: Any, second: Any) -> list[Any]:
    values: list[Any] = []
    seen: set[str] = set()
    for source in (first, second):
        if not isinstance(source, list):
            continue
        for value in source:
            try:
                key = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
            except (TypeError, ValueError):
                key = repr(value)
            if key in seen:
                continue
            seen.add(key)
            values.append(value)
    return values


def _stable_union_scalar_or_list(first: Any, second: Any) -> list[Any]:
    def as_list(value: Any) -> list[Any]:
        if isinstance(value, list):
            return value
        return [] if value in (None, "") else [value]

    return _stable_union_values(as_list(first), as_list(second))


CUSTOMER_SCALAR_REFERENCE_FIELDS = frozenset(
    {
        "customerId",
        "customer",
        "transferFromCustomerId",
        "sourceCustomerId",
        "targetCustomerId",
        "toCustomerId",
    }
)
CUSTOMER_LIST_REFERENCE_FIELDS = frozenset({"customerIds", "linkedCustomerIds"})


def _rewrite_customer_references(value: Any, duplicate_id: str, keep_id: str) -> tuple[Any, bool]:
    """Recursively rewrite only known relationship keys, including history lists."""
    if isinstance(value, list):
        output: list[Any] = []
        changed = False
        for child in value:
            rewritten, child_changed = _rewrite_customer_references(
                child, duplicate_id, keep_id
            )
            output.append(rewritten)
            changed = changed or child_changed
        return output, changed
    if not isinstance(value, dict):
        return value, False

    output: dict[str, Any] = {}
    changed = False
    for key, child in value.items():
        if key in CUSTOMER_SCALAR_REFERENCE_FIELDS and str(child or "") == duplicate_id:
            output[key] = keep_id
            changed = True
            continue
        if key in CUSTOMER_LIST_REFERENCE_FIELDS and isinstance(child, list):
            rewritten_ids: list[Any] = []
            seen_ids: set[str] = set()
            list_changed = False
            for raw_id in child:
                rewritten = keep_id if str(raw_id) == duplicate_id else raw_id
                if rewritten != raw_id:
                    list_changed = True
                fingerprint = str(rewritten)
                if fingerprint in seen_ids:
                    list_changed = True
                    continue
                seen_ids.add(fingerprint)
                nested, nested_changed = _rewrite_customer_references(
                    rewritten, duplicate_id, keep_id
                )
                rewritten_ids.append(nested)
                list_changed = list_changed or nested_changed
            output[key] = rewritten_ids
            changed = changed or list_changed
            continue
        rewritten, child_changed = _rewrite_customer_references(
            child, duplicate_id, keep_id
        )
        output[key] = rewritten
        changed = changed or child_changed
    return output, changed


def _merge_customer_data(keep: dict[str, Any], duplicate: dict[str, Any]) -> dict[str, Any]:
    """Keep the chosen identity while retaining non-conflicting duplicate data."""

    def combine(preferred: Any, fallback: Any) -> Any:
        if isinstance(preferred, dict) and isinstance(fallback, dict):
            result = dict(fallback)
            for key, value in preferred.items():
                result[key] = combine(value, fallback.get(key)) if key in fallback else value
            return result
        if isinstance(preferred, list) and isinstance(fallback, list):
            return _stable_union_values(preferred, fallback)
        if preferred in (None, "") and fallback not in (None, ""):
            return fallback
        return preferred

    merged = combine(keep, duplicate)
    if not isinstance(merged, dict):
        merged = dict(keep)

    phones: list[Any] = []
    seen_phones: set[str] = set()
    for value in [*_customer_phone_candidates(keep), *_customer_phone_candidates(duplicate)]:
        display = _customer_phone_display(value)
        if not display:
            continue
        key = _canonical_customer_phone(value) or f"display:{display.casefold()}"
        if key in seen_phones:
            continue
        seen_phones.add(key)
        # Preserve object entries (label and other metadata), not only display.
        phones.append(value)
    if phones:
        merged["phones"] = phones
    # The modern phones[] collection is authoritative after a merge. Keeping
    # scalar aliases would make exports show the same contact more than once.
    merged.pop("phone", None)
    merged.pop("phoneNumber", None)

    merged["profileLinks"] = _stable_union_scalar_or_list(
        keep.get("profileLinks"), duplicate.get("profileLinks")
    )
    return _normalize_customer_phone_storage(merged, modern_authoritative=True)


def _customer_merge_write_row(
    conn: Any, row: Any, data: dict[str, Any], *, deleted: bool | None = None
) -> dict[str, Any]:
    baseline = int(row["last_modified"])
    modified = max(now_ms(), baseline + 1)
    clean = sanitize_json(data or {}) or {}
    clean["id"] = str(row["id"])
    clean["_created"] = clean.get("_created") or int(row["created_at"])
    clean["_lastModified"] = modified
    if row.get("created_by") is not None:
        clean["createdBy"] = str(row["created_by"])
    else:
        clean.pop("createdBy", None)
    is_deleted = bool(row["deleted"]) if deleted is None else bool(deleted)
    clean["_deleted"] = is_deleted
    result = conn.execute(
        text(
            "UPDATE entities SET data_json=:data,last_modified=:modified,deleted=:deleted "
            "WHERE type=:type AND id=:id AND last_modified=:baseline"
        ),
        {
            "data": json_dumps(clean),
            "modified": modified,
            "deleted": is_deleted,
            "type": str(row["type"]),
            "id": str(row["id"]),
            "baseline": baseline,
        },
    )
    if result.rowcount != 1:
        raise HTTPException(status_code=409, detail="Conflict: linked record has changed")
    return {
        "id": str(row["id"]),
        "type": str(row["type"]),
        "deleted": is_deleted,
        "createdAt": int(row["created_at"]),
        "createdBy": row.get("created_by"),
        "lastModified": modified,
        "data": clean,
    }


_CUSTOMER_MERGE_LINK_COLLECTIONS = ("receipts", "ads", "pages")  # canonical lock order; customers last


def _customer_merge_linked_ids(conn: Any, duplicate_id: str, keep_id: str) -> dict[str, list[str]]:
    """Ids of every page/receipt/ad row the merge would rewrite (media-stripped).

    Runs BEFORE any row lock (discovery) and again AFTER the customer locks
    (verification). Same projection as the money scans, so no photos travel to
    Python; deleted rows are included on purpose (tombstones are rewritten
    too). The "would change" decision reuses _rewrite_customer_references, so
    nested history keys are found exactly as the write path finds them. Rows
    read here are NEVER written back: they lack their images.
    """
    dialect = str(get_engine().dialect.name or "")
    found: dict[str, list[str]] = {name: [] for name in _CUSTOMER_MERGE_LINK_COLLECTIONS}
    for collection in _CUSTOMER_MERGE_LINK_COLLECTIONS:
        data_expression = "data_json"
        if INLINE_MEDIA_FIELDS.get(collection):
            projection = _inline_media_sql_projection(collection, dialect)
            if projection is None:
                raise RuntimeError(
                    f"Inline-media projection is unavailable for database dialect {dialect!r}"
                )
            data_expression = projection[0]
        rows = conn.execute(
            text(f"SELECT id,{data_expression} AS data_json FROM entities WHERE type=:type ORDER BY id"),
            {"type": collection},
        ).mappings().all()
        for row in rows:
            data = json_loads(row.get("data_json") or "{}") or {}
            if not isinstance(data, dict):
                continue
            _rewritten, changed = _rewrite_customer_references(data, duplicate_id, keep_id)
            if changed:
                found[collection].append(str(row["id"]))
    return found


def _merge_customers_atomic(
    actor: dict[str, Any], body: CustomerMergeRequest
) -> dict[str, Any]:
    actor_id = sanitize_str(str(actor.get("id") or ""), 80)
    keep_id = validate_entity_id(body.keepCustomerId)
    duplicate_id = validate_entity_id(body.duplicateCustomerId)
    if keep_id == duplicate_id:
        raise HTTPException(status_code=400, detail="Choose two different customers to merge")
    idem = sanitize_str(body.idempotencyKey, 120)
    request_hash = _customer_merge_request_hash(actor_id, body)
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    # SQLite: the merge rewrites receipt/ad rows, so it must hold the money
    # guard as well (phone -> financial, the same order as upsert/patch).
    guard = nullcontext() if postgres else _SQLITE_CUSTOMER_PHONE_LOCK
    money_guard = nullcontext() if postgres else _SQLITE_FINANCIAL_LOCK

    def check_customers(keep_row: Any, duplicate_row: Any) -> tuple[dict[str, Any], dict[str, Any]]:
        for row in (keep_row, duplicate_row):
            if not row or bool(row["deleted"]):
                raise HTTPException(status_code=404, detail="Customer not found")
        if int(keep_row["last_modified"]) != int(body.expectedKeepLastModified):
            raise HTTPException(status_code=409, detail="Conflict: customer to keep has changed")
        if int(duplicate_row["last_modified"]) != int(body.expectedDuplicateLastModified):
            raise HTTPException(status_code=409, detail="Conflict: duplicate customer has changed")
        keep_data = json_loads(keep_row.get("data_json") or "{}") or {}
        duplicate_data = json_loads(duplicate_row.get("data_json") or "{}") or {}
        if not (_customer_phone_keys(keep_data) & _customer_phone_keys(duplicate_data)):
            raise HTTPException(
                status_code=409,
                detail="Customers can only be merged when they share a phone number",
            )
        return keep_data, duplicate_data

    with guard, money_guard:
        with db_conn() as conn:
            _lock_idempotency_key(
                conn, idem, postgres=postgres, namespace="customerMerge"
            )
            marker_id = _customer_merge_marker_id(idem)
            marker_row = _customer_merge_row(
                conn, CUSTOMER_MERGE_MUTATION_COLLECTION, marker_id
            )
            if marker_row:
                marker_data = json_loads(marker_row.get("data_json") or "{}") or {}
                if (
                    str(marker_data.get("actorId") or "") != actor_id
                    or str(marker_data.get("requestHash") or "") != request_hash
                ):
                    raise HTTPException(status_code=409, detail="Idempotency key was already used")
                return _customer_merge_replay(conn, marker_data)

            # Fail fast on a stale request WITHOUT locks; re-checked under them.
            check_customers(
                _customer_merge_row(conn, "customers", keep_id),
                _customer_merge_row(conn, "customers", duplicate_id),
            )

            # 1. Discover linked rows without locks, media-stripped.
            discovered = _customer_merge_linked_ids(conn, duplicate_id, keep_id)

            # 2. Money lock order: receipts -> ads -> pages, each sorted by id.
            #    Locking the customers FIRST (the old order) deadlocked against
            #    every money path, which locks receipts -> ads -> customers.
            locked_rows: dict[str, dict[str, Any]] = {name: {} for name in _CUSTOMER_MERGE_LINK_COLLECTIONS}
            for collection in _CUSTOMER_MERGE_LINK_COLLECTIONS:
                for row_id in sorted(set(discovered[collection])):
                    row = _clothes_lock_row(conn, collection, row_id, postgres=postgres)
                    if row is not None:
                        locked_rows[collection][row_id] = row

            # 3. Customers LAST; the stable order still keeps two admins apart.
            locked_customers: dict[str, Any] = {}
            for customer_id in sorted((keep_id, duplicate_id)):
                locked_customers[customer_id] = _clothes_lock_row(
                    conn, "customers", customer_id, postgres=postgres
                )
            keep_row = locked_customers[keep_id]
            duplicate_row = locked_customers[duplicate_id]
            keep_data, duplicate_data = check_customers(keep_row, duplicate_row)
            merged_customer_data = _merge_customer_data(keep_data, duplicate_data)
            merged_customer_data["id"] = keep_id
            keep_name = _customer_name_stamp(merged_customer_data)

            # 4. Re-verify under the locks. A row that started referencing the
            #    duplicate after discovery is not locked; never take a new
            #    receipt/ad lock after the customer lock (that IS the deadlock
            #    order) - return a retryable conflict instead.
            current = _customer_merge_linked_ids(conn, duplicate_id, keep_id)
            for collection in _CUSTOMER_MERGE_LINK_COLLECTIONS:
                if set(current[collection]) - set(locked_rows[collection]):
                    raise HTTPException(
                        status_code=409,
                        detail="Conflict: linked records changed during the merge; retry",
                    )

            # 5. Apply from the LOCKED, full rows (photos intact).
            updated: dict[str, list[dict[str, Any]]] = {
                "pages": [], "receipts": [], "ads": []
            }
            for collection in _CUSTOMER_MERGE_LINK_COLLECTIONS:
                for row_id in sorted(locked_rows[collection]):
                    row = locked_rows[collection][row_id]
                    data = json_loads(row.get("data_json") or "{}") or {}
                    if not isinstance(data, dict):
                        continue
                    moved = str(data.get("customerId") or "") == duplicate_id
                    data, changed = _rewrite_customer_references(
                        data, duplicate_id, keep_id
                    )
                    if not changed:
                        continue  # re-pointed elsewhere before our lock landed
                    if moved and keep_name and collection in CUSTOMER_NAME_STAMP_TYPES:
                        data["customerName"] = keep_name  # not the merged-away customer's name
                    if collection in {"receipts", "ads"} and not bool(row.get("deleted")):  # a tombstone moves no money
                        assert_financial_period_open(collection, data, conn=conn)
                    updated[collection].append(
                        _customer_merge_write_row(conn, row, data)
                    )

            customer = _customer_merge_write_row(conn, keep_row, merged_customer_data)
            duplicate_data = dict(duplicate_data)
            duplicate_data["mergedIntoCustomerId"] = keep_id
            duplicate_data["mergedAt"] = now_ms()
            duplicate_data["mergedBy"] = actor_id
            duplicate = _customer_merge_write_row(
                conn, duplicate_row, duplicate_data, deleted=True
            )

            marker_data = {
                "actorId": actor_id,
                "requestHash": request_hash,
                "idempotencyKey": idem,
                "keepCustomerId": keep_id,
                "duplicateCustomerId": duplicate_id,
                "updatedPageIds": [item["id"] for item in updated["pages"]],
                "updatedReceiptIds": [item["id"] for item in updated["receipts"]],
                "updatedAdIds": [item["id"] for item in updated["ads"]],
            }
            _insert_entity_in_transaction(
                conn,
                CUSTOMER_MERGE_MUTATION_COLLECTION,
                marker_id,
                marker_data,
                actor_id,
            )
            return {
                "customer": customer,
                "updatedPages": updated["pages"],
                "updatedReceipts": updated["receipts"],
                "updatedAds": updated["ads"],
                "duplicate": duplicate,
                "replayed": False,
            }


@app.post("/api/customers/merge", response_model=CustomerMergeResponse)
def merge_customers(
    body: CustomerMergeRequest,
    request: Request,
    include_media: bool = True,
    admin: dict[str, Any] = Depends(require_admin),
):
    """Deliberately consolidate two same-phone customers without deleting history."""
    require_same_origin(request)
    result = _merge_customers_atomic(admin, body)
    if not result.get("replayed"):
        audit(
            str(admin.get("id") or ""),
            "merge",
            "customers",
            result["customer"]["id"],
            "Merged a duplicate customer and reassigned linked records",
            {
                "duplicateCustomerId": result["duplicate"]["id"],
                "updatedPages": len(result["updatedPages"]),
                "updatedReceipts": len(result["updatedReceipts"]),
                "updatedAds": len(result["updatedAds"]),
            },
        )
    response_result = dict(result)
    response_result["customer"] = _project_entity_media_for_user(
        result["customer"], admin, include_media
    )
    response_result["duplicate"] = _project_entity_media_for_user(
        result["duplicate"], admin, include_media
    )
    for key in ("updatedPages", "updatedReceipts", "updatedAds"):
        response_result[key] = [
            _project_entity_media_for_user(entity, admin, include_media)
            for entity in result[key]
        ]
    return CustomerMergeResponse(**response_result)


def _sync_watermark_max(
    conn: Any,
    collection: str,
    *,
    created_by: str | None = None,
    assigned_to: str | None = None,
    personal_user_id: str | None = None,
    referenced_customer_by: str | None = None,
) -> int:
    dialect = str(get_engine().dialect.name or "")

    def json_value(alias: str, key: str) -> str:
        if dialect == "postgresql":
            return f"({alias}.data_json::jsonb ->> '{key}')"
        return f"json_extract({alias}.data_json, '$.{key}')"

    where = ["e.type=:type"]
    params: dict[str, Any] = {"type": collection}
    if assigned_to or personal_user_id:  # served by the partial (deleted=false) JSON indexes; a lower cursor re-delivers
        where.append("e.deleted=false")
    if created_by:
        where.append("e.created_by=:created_by")
        params["created_by"] = created_by
    if assigned_to:
        where.append(f"{json_value('e', 'deliveryPersonId')}=:assigned_to")
        params["assigned_to"] = assigned_to
    if personal_user_id:
        if collection == "walletTransactions":
            where.append(
                f"({json_value('e', 'fromUserId')}=:personal_uid OR "
                f"{json_value('e', 'toUserId')}=:personal_uid)"
            )
        else:
            where.append(f"{json_value('e', 'userId')}=:personal_uid")
        params["personal_uid"] = personal_user_id
    if referenced_customer_by:
        where.append(
            f"e.id IN (SELECT {json_value('d', 'customerId')} FROM entities d "
            "WHERE d.type IN ('ads','receipts') AND d.deleted=false "
            f"AND {json_value('d', 'deliveryPersonId')}=:delivery_uid)"
        )
        params["delivery_uid"] = referenced_customer_by
    value = conn.execute(
        text(f"SELECT COALESCE(MAX(e.last_modified),0) FROM entities e WHERE {' AND '.join(where)}"),
        params,
    ).scalar()
    return max(0, int(value or 0))


@app.get("/api/sync/watermarks")
def get_sync_watermarks(user: dict[str, Any] = Depends(current_user)):
    """Capture visibility-scoped collection cursors before a keyset full load."""
    role_lower = str(user.get("role") or "").lower()
    uid = sanitize_str(str(user.get("id") or ""))[:80]
    clothes_entitled = _has_active_clothes_subscription(user)
    ad_maker_entitled = _has_active_ad_maker_subscription(user)
    watermarks: dict[str, int] = {}
    with db_conn() as conn:
        if str(get_engine().dialect.name or "") == "postgresql":
            # All MAX reads below must describe one instant, not a sequence of
            # independently advancing READ COMMITTED snapshots.
            conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"))
        for collection in SYNC_WATERMARK_COLLECTIONS:
            if collection in CLOTHES_BUSINESS_COLLECTIONS and not clothes_entitled:
                continue
            if collection == AD_CAMPAIGN_COLLECTION and not ad_maker_entitled:
                continue
            if collection in PERSONAL_SCOPED_COLLECTIONS and role_lower != "admin":
                if uid:
                    watermarks[collection] = _sync_watermark_max(
                        conn, collection, personal_user_id=uid
                    )
                continue
            if role_lower == "delivery" and collection in {"ads", "receipts", "customers"}:  # other grants use the generic rule
                if collection == "customers":
                    watermarks[collection] = _sync_watermark_max(conn, collection, referenced_customer_by=uid)
                else:
                    watermarks[collection] = _sync_watermark_max(conn, collection, assigned_to=uid)
                continue

            module = _module_for_collection(collection)
            action = _action_for_collection(collection, "view")
            can_view_all = collection == "exchangeRateHistory" or user_has_permission(
                user, module, action
            )
            if can_view_all:
                watermarks[collection] = _sync_watermark_max(conn, collection)
            elif uid and user_has_permission(
                user, module, action, record_creator_id=uid
            ):
                watermarks[collection] = _sync_watermark_max(
                    conn, collection, created_by=uid
                )
    return {"watermarks": watermarks, "dataCompatibilityVersion": DATA_COMPATIBILITY_VERSION}


@app.get("/api/collections/{collection}", response_model=list[EntityResponse])
def get_collection(
    collection: str,
    updated_since: Optional[int] = None,
    limit: int = 500,
    offset: int = 0,
    include_deleted: bool = False,
    include_media: bool = True,
    before_created_at: Optional[int] = None,
    before_id: Optional[str] = None,
    after_last_modified: Optional[int] = None,
    after_id: Optional[str] = None,
    user: dict[str, Any] = Depends(current_user),
):
    _reject_non_store_collection(collection)
    role_lower = str(user.get("role") or "").lower()
    include_media = _can_include_entity_media(user, collection, include_media)
    if collection in CLOTHES_BUSINESS_COLLECTIONS:
        _require_clothes_subscription(user)
    if collection == AD_CAMPAIGN_COLLECTION:
        # READS are deliberately NOT subscription-gated — an expired customer
        # must still see the campaigns holding their money (every mutating
        # route keeps the gate). Campaign thumbnails must not make every
        # sync/list response carry megabytes of base64: GET-by-id hydrates.
        include_media = False
    if collection == "walletPaymentRequests":
        include_media = False  # transfer-receipt photos hydrate by id only
    _recent_delta = updated_since is not None and now_ms() - int(updated_since or 0) <= 24 * 3600 * 1000
    if collection in {"receipts", "ads"} and include_media and limit > 25 and not _recent_delta:  # only a RECENT delta poll carries few rows
        from .rate_limiter import check_rate_limit  # 8 MB per photo: throttle, not refuse (older clients may still ask)
        _ok, _left, _retry_ms = check_rate_limit(f"{collection}-media-list:{user['id']}", max_attempts=30, window_ms=60 * 1000)
        if not _ok:
            raise HTTPException(status_code=429, detail="Too many receipt listings with media; hydrate photos by id",
                                headers={"Retry-After": str(max(1, int((_retry_ms or 0) / 1000)))})

    full_pair = before_created_at is not None or before_id is not None
    delta_pair = after_last_modified is not None or after_id is not None
    if (before_created_at is None) != (before_id is None):
        raise HTTPException(status_code=400, detail="before_created_at and before_id are required together")
    if (after_last_modified is None) != (after_id is None):
        raise HTTPException(status_code=400, detail="after_last_modified and after_id are required together")
    if full_pair and (updated_since is not None or delta_pair):
        raise HTTPException(status_code=400, detail="Full and delta cursors cannot be mixed")
    if delta_pair and updated_since is None:
        raise HTTPException(status_code=400, detail="updated_since is required with a delta cursor")
    if before_created_at is not None and before_created_at < 0:
        raise HTTPException(status_code=400, detail="Invalid full cursor")
    if after_last_modified is not None and after_last_modified < 0:
        raise HTTPException(status_code=400, detail="Invalid delta cursor")

    # Personal money records (wallet ledger, subscriptions): every non-admin —
    # regardless of role or granted permissions — receives ONLY their own rows.
    # Previously these 403'd for all non-delivery non-admins (no grantable
    # module exists), so employees' wallet/subscription data was silently
    # wiped to [] on every load.
    if collection in PERSONAL_SCOPED_COLLECTIONS and role_lower != "admin":
        uid = sanitize_str(str(user.get("id") or ""))[:80]
        if not uid:
            raise HTTPException(status_code=403, detail="Forbidden")
        rows = list_entities(
            collection,
            updated_since=updated_since,
            include_deleted=False,
            limit=limit,
            offset=offset,
            personal_user_id=uid,
            before_created_at=before_created_at,
            before_id=before_id,
            after_last_modified=after_last_modified,
            after_id=after_id,
            include_media=include_media,
        )
        return [
            EntityResponse(**_project_entity_contacts_for_user(i, user))
            for i in rows
        ]

    # Delivery users should only see records assigned to them (deliveryPersonId == user.id).
    # This avoids leaking the full Ads/Receipts/Customers database to drivers.
    if role_lower == "delivery":
        uid = sanitize_str(str(user.get("id") or ""))[:80]
        if not uid:
            raise HTTPException(status_code=403, detail="Forbidden")

        if collection in {"ads", "receipts"}:
            items = list_entities(
                collection,
                updated_since=updated_since,
                limit=limit,
                offset=offset,
                include_deleted=False,
                assigned_to=uid,
                before_created_at=before_created_at,
                before_id=before_id,
                after_last_modified=after_last_modified,
                after_id=after_id,
                include_media=include_media,
            )
            return [
                EntityResponse(**_project_entity_contacts_for_user(i, user))
                for i in items
            ]

        if collection == "customers":
            items = list_entities(
                "customers",
                updated_since=updated_since,
                limit=limit,
                offset=offset,
                include_deleted=False,
                referenced_customer_by=uid,
                before_created_at=before_created_at,
                before_id=before_id,
                after_last_modified=after_last_modified,
                after_id=after_id,
                include_media=include_media,
            )
            return [
                EntityResponse(**_project_entity_contacts_for_user(i, user))
                for i in items
            ]

    module = _module_for_collection(collection)
    action = _action_for_collection(collection, "view")
    can_view_all = user_has_permission(user, module, action)
    can_view_own = user_has_permission(user, module, action, record_creator_id=str(user.get("id") or ""))
    # Exchange-rate history is non-sensitive reference data every client needs
    # to render historical money conversions (same policy as /api/bootstrap) —
    # readable by ANY authenticated user. Writes stay gated on
    # settings.manageExchangeRate via _action_for_collection.
    if collection == "exchangeRateHistory":
        can_view_all = True
    if not can_view_all and not can_view_own:
        raise HTTPException(status_code=403, detail="Forbidden")

    # include_deleted is only allowed if user has delete permission
    if include_deleted and not user_has_permission(user, module, _action_for_collection(collection, "delete")):
        include_deleted = False

    created_by_filter = None if can_view_all else str(user.get("id") or "")
    # Campaign privacy belongs to the RECORD, not to who is asking. Keying it
    # on the "review" permission meant a staff account granted plain
    # adCampaignRequests.view (no review) skipped the scope entirely and read
    # every customer's private Draft. Every non-admin now gets the workflow
    # scope; their OWN drafts stay visible via the owner exemption below.
    ad_campaign_reviewer_scope = (
        collection == AD_CAMPAIGN_COLLECTION
        and role_lower != "admin"
    )
    items = list_entities(
        collection,
        updated_since=updated_since,
        limit=limit,
        offset=offset,
        include_deleted=include_deleted if can_view_all else False,
        created_by=created_by_filter,
        before_created_at=before_created_at,
        before_id=before_id,
        after_last_modified=after_last_modified,
        after_id=after_id,
        include_media=include_media,
        ad_campaign_reviewer_scope=ad_campaign_reviewer_scope,
        campaign_owner_id=str(user.get("id") or "") if ad_campaign_reviewer_scope else None,
    )
    return [
        EntityResponse(**_project_entity_contacts_for_user(i, user))
        for i in items
    ]


def _enforce_delivery_role_write_scope(
    user: dict[str, Any], collection: str, existing: dict[str, Any] | None
) -> None:
    """Drivers may write only what they may read: their own assignments.

    Reads and the ads/receipts PATCH already applied this boundary; delete,
    batch delete, the generic create and the customers PATCH did not, so a
    driver holding a broad grant could reach another driver's receipt or an
    unreferenced customer through them.
    """
    if str(user.get("role") or "").lower() != "delivery":
        return
    uid = str(user.get("id") or "")
    data = (existing or {}).get("data") or {}
    if collection in {"ads", "receipts"}:
        if str(data.get("deliveryPersonId") or "") != uid:
            raise HTTPException(status_code=403, detail="Forbidden")
        return
    if collection == "customers":
        cid = str((existing or {}).get("id") or "")
        if not cid or not _delivery_customer_is_referenced(cid, uid):
            raise HTTPException(status_code=403, detail="Forbidden")
    # Other collections keep their own permission checks (a driver who is
    # also a Studio subscriber may still delete their own draft).


def _delivery_customer_is_referenced(customer_id: str, delivery_user_id: str) -> bool:
    """Whether an active assigned ad/receipt references this customer."""
    customer_id = validate_entity_id(customer_id)
    delivery_user_id = validate_entity_id(delivery_user_id)
    dialect = str(get_engine().dialect.name or "")
    with db_conn() as conn:
        try:
            if dialect == "postgresql":
                sql = (
                    "SELECT 1 FROM entities WHERE type IN ('ads','receipts') "
                    "AND deleted=false "
                    "AND (data_json::jsonb ->> 'customerId')=:customer_id "
                    "AND (data_json::jsonb ->> 'deliveryPersonId')=:delivery_user_id LIMIT 1"
                )
            else:
                sql = (
                    "SELECT 1 FROM entities WHERE type IN ('ads','receipts') "
                    "AND deleted=false "
                    "AND json_extract(data_json, '$.customerId')=:customer_id "
                    "AND json_extract(data_json, '$.deliveryPersonId')=:delivery_user_id LIMIT 1"
                )
            return conn.execute(
                text(sql),
                {"customer_id": customer_id, "delivery_user_id": delivery_user_id},
            ).first() is not None
        except Exception:
            # JSON SQL may be unavailable on older SQLite builds. This fallback
            # is unbounded on purpose: authorization must never become incorrect
            # merely because the referenced row is beyond a paging cap.
            rows = conn.execute(
                text(
                    "SELECT data_json FROM entities "
                    "WHERE type IN ('ads','receipts') AND deleted=false"
                )
            ).mappings().all()
            for row in rows:
                data = json_loads(row.get("data_json") or "{}") or {}
                if (
                    str(data.get("customerId") or "") == customer_id
                    and str(data.get("deliveryPersonId") or "") == delivery_user_id
                ):
                    return True
            return False


@app.get("/api/collections/{collection}/{entity_id}", response_model=EntityResponse)
def get_collection_item(
    collection: str,
    entity_id: str,
    include_media: bool = True,  # false: the lean copy (_mediaOmitted), as the list route gives
    user: dict[str, Any] = Depends(current_user),
):
    _reject_non_store_collection(collection)
    role_lower = str(user.get("role") or "").lower()
    if collection in CLOTHES_BUSINESS_COLLECTIONS:
        _require_clothes_subscription(user)
    # adCampaignRequests reads stay open after expiry (money visibility);
    # ownership scoping below still applies.
    # Personal records belong to the signed-in account for EVERY role. Check
    # this before the delivery-business scope, just like list/bootstrap, so a
    # driver can hydrate their own wallet proof without seeing anyone else's.
    if collection in PERSONAL_SCOPED_COLLECTIONS and role_lower != "admin":
        item = get_entity(collection, entity_id)
        if not item or item.get("deleted"):
            raise HTTPException(status_code=404, detail="Not found")
        if not _owns_personal_record(collection, item.get("data"), str(user.get("id") or "")):
            raise HTTPException(status_code=403, detail="Forbidden")
        return EntityResponse(**_project_entity_media_for_user(item, user, include_media))

    if role_lower == "delivery":
        if collection in {"ads", "receipts"}:
            item = get_entity(collection, entity_id)
            if not item or item.get("deleted"):
                raise HTTPException(status_code=404, detail="Not found")
            data = item.get("data") or {}
            if str(data.get("deliveryPersonId") or "") != str(user.get("id") or ""):
                raise HTTPException(status_code=403, detail="Forbidden")
            return EntityResponse(**_project_entity_media_for_user(item, user, include_media))
        if collection == "customers":
            item = get_entity(collection, entity_id)
            if not item or item.get("deleted"):
                raise HTTPException(status_code=404, detail="Not found")
            if not _delivery_customer_is_referenced(entity_id, str(user.get("id") or "")):
                raise HTTPException(status_code=403, detail="Forbidden")
            return EntityResponse(**_project_entity_media_for_user(item, user, include_media))
        # Any other collection takes the view / viewOwn checks below, as in the list route: a driver
        # granted pages.view hydrates a page; one who runs a shop or Studio drafts reads only its own.

    module = _module_for_collection(collection)
    action = _action_for_collection(collection, "view")
    # Exchange-rate history: non-sensitive reference data, readable by any
    # authenticated user (mirrors get_collection / bootstrap).
    if collection != "exchangeRateHistory" and not user_has_permission(user, module, action) and not user_has_permission(
        user, module, action, record_creator_id=str(user.get("id") or "")
    ):
        raise HTTPException(status_code=403, detail="Forbidden")

    item = get_entity(collection, entity_id)
    if not item or item.get("deleted"):
        raise HTTPException(status_code=404, detail="Not found")

    if (
        collection == AD_CAMPAIGN_COLLECTION
        and role_lower != "admin"
        # Keyed on the RECORD, not on holding "review": a view-only staff
        # account used to skip this guard entirely. The owner still reads
        # their own draft.
        and str(item.get("createdBy") or (item.get("data") or {}).get("createdBy") or "")
        != str(user.get("id") or "")
        and str((item.get("data") or {}).get("status") or "Draft")
        not in {"Submitted", "Approved", "Rejected", "Stopped"}
    ):
        # Do not reveal whether a customer's private editable draft exists.
        raise HTTPException(status_code=404, detail="Not found")

    # If user only has viewOwn, enforce creator ownership
    creator = item.get("createdBy") or (item.get("data") or {}).get("createdBy") or (item.get("data") or {}).get("creatorId")
    if collection == "exchangeRateHistory":
        return EntityResponse(**_project_entity_media_for_user(item, user, include_media))
    if user_has_permission(user, module, action):
        return EntityResponse(**_project_entity_media_for_user(item, user, include_media))
    if user_has_permission(user, module, action, record_creator_id=str(creator or "")):
        return EntityResponse(**_project_entity_media_for_user(item, user, include_media))

    raise HTTPException(status_code=403, detail="Forbidden")


def _refuse_unseen_customer_reference(user: dict[str, Any], collection: str, data: Any, existing_data: dict[str, Any] | None = None) -> None:
    refuse_unseen_customer_reference(user, collection, data, existing_data, get_entity=get_entity, clean_text=sanitize_str)  # server/store_guards.py


@app.post("/api/collections/{collection}", response_model=EntityResponse)
def create_collection_item(
    collection: str,
    body: EntityCreateRequest,
    request: Request,
    include_media: bool = True,
    user: dict[str, Any] = Depends(current_user),
):
    require_same_origin(request)
    _reject_non_store_collection(collection)
    _refuse_oversized_record(body.data)
    if collection in CLOTHES_BUSINESS_COLLECTIONS:
        _require_clothes_subscription(user)
    if collection == AD_CAMPAIGN_COLLECTION:
        _require_ad_maker_subscription(user)
    validate_relationship_ids(sanitize_json(body.data or {}) or {})  # validate what will be stored (sanitising rewrites keys)
    if collection == "walletPaymentRequests":
        raise HTTPException(status_code=405, detail="Use /api/wallet/payment-requests")
    if collection in CLOTHES_ORDER_SERVER_CONTROLLED_COLLECTIONS:
        raise HTTPException(
            status_code=405,
            detail="Clothes orders must be changed through the transactional clothes API",
        )
    if collection in FINANCIAL_MUTATION_COLLECTIONS:
        raise HTTPException(status_code=405, detail="Financial mutation records are server-controlled")
    module = _module_for_collection(collection)
    _refuse_unseen_customer_reference(user, collection, body.data)

    # Compatibility bridge for existing clients: old builds still POST these
    # collections through the generic route.  They now go through exactly the
    # same server-authoritative atomic operations as the dedicated endpoints;
    # arbitrary ledger/subscription rows are never accepted.
    if collection == "walletTransactions":
        data = sanitize_json(body.data or {}) or {}
        tx_type = sanitize_str(str(data.get("type") or "")).lower()[:40]
        if tx_type == "credit":
            saved, created = _wallet_top_up_atomic(
                user,
                user_id=str(data.get("toUserId") or ""),
                amount_minor=data.get("amountMinor"),
                currency=data.get("currency"),
                idempotency_key=data.get("idempotencyKey"),
                memo=data.get("memo"),
                requested_id=body.id,
            )
        elif tx_type == "transfer":
            if str(data.get("fromUserId") or "") != str(user.get("id") or ""):
                raise HTTPException(status_code=403, detail="A transfer can only debit the authenticated user")
            saved, created = _wallet_transfer_atomic(
                user,
                to_user_id=str(data.get("toUserId") or ""),
                amount_minor=data.get("amountMinor"),
                currency=data.get("currency"),
                idempotency_key=data.get("idempotencyKey"),
                memo=data.get("memo"),
                requested_id=body.id,
            )
        elif tx_type == "reversal":
            saved, created = _wallet_reversal_atomic(
                user, str(data.get("referenceId") or ""), data.get("memo")
            )
        else:
            raise HTTPException(
                status_code=403,
                detail="Wallet ledger rows must be created through a supported server operation",
            )
        if created:
            audit(str(user.get("id")), "create", collection, saved["id"], f"Created wallet {tx_type}", {})
        return EntityResponse(**_project_entity_media_for_user(saved, user, include_media))

    if collection == "serviceSubscriptions":
        data = sanitize_json(body.data or {}) or {}
        saved, created, payment = _subscription_purchase_atomic(
            user,
            service_id=str(data.get("serviceId") or ""),
            idempotency_key=str(data.get("idempotencyKey") or ""),
            user_id=str(data.get("userId") or "") or None,
            requested_id=body.id,
        )
        if created:
            audit(
                str(user.get("id")),
                "create",
                collection,
                saved["id"],
                f"Purchased subscription {data.get('serviceId') or ''}",
                {"paymentTxId": payment.get("id") if payment else None},
            )
        return EntityResponse(**_project_entity_media_for_user(saved, user, include_media))

    if not user_has_permission(user, module, _action_for_collection(collection, "add")):
        raise HTTPException(status_code=403, detail="Forbidden")

    generic_data = sanitize_json(body.data or {}) or {}
    if (
        collection in {"ads", "receipts"}
        and str(user.get("role") or "").lower() == "delivery"
        and str(generic_data.get("deliveryPersonId") or "")
        and not is_within_delivery_scope(user, generic_data)
    ):
        # A driver may not create a job assigned to another driver through
        # the generic route (the transactional ad route already refuses it).
        raise HTTPException(status_code=403, detail="Forbidden")
    protect_company_coverage_fields(collection, generic_data)
    require_data_url_media(COUNTED_MEDIA_FIELDS.get(collection) or (), generic_data)
    if collection == "ads":
        enforce_ad_photo_mutation_permissions(
            generic_data, None,
            can_upload=user_has_permission(user, "ads", "uploadPhotos"),
            can_view=user_has_permission(user, "ads", "viewPhotos"),
        )
    if collection == "ads" and set(generic_data) & META_AD_SERVER_FIELDS:
        raise HTTPException(status_code=403, detail="Meta synchronization fields are server-controlled")
    if collection == "pages" and set(generic_data) & META_PAGE_SERVER_FIELDS:
        raise HTTPException(status_code=403, detail="Meta page identity fields are server-controlled")
    if collection == "ads" and (
        set(generic_data) & AD_FUNDING_FIELDS
        or str(generic_data.get("status") or "") == "Stopped"
    ):
        raise HTTPException(status_code=405, detail="Ad funding must use /api/ads/mutate")
    if collection == "receipts" and (
        str(generic_data.get("receiptType") or "") == "TRANSFER_IN"
        or set(generic_data) & (RECEIPT_TRANSFER_FIELDS - {"receiptType"})
    ):
        raise HTTPException(status_code=405, detail="Transferred receipts must use /api/receipts/transfers")
    if collection == "appSettings" and str(generic_data.get("settingKey") or "") == PLAN_SETTINGS_KEY:
        # The plan catalog decides what customers are charged. Its own endpoint
        # enforces serviceIds immutability, version sequencing and an audit
        # entry; a raw record here would bypass all three.
        raise HTTPException(status_code=405, detail="Use PUT /api/admin/subscription-plans to change plan pricing")
    if collection in {"receipts", "ads"} and str(generic_data.get("customerId") or "").strip():
        _refuse_deleted_customer(str(generic_data.get("customerId")).strip())

    entity_id = validate_entity_id(body.id or new_id(collection[:10] or "id"))

    # Create must not overwrite existing records
    if collection != AD_CAMPAIGN_COLLECTION and get_entity_meta(collection, entity_id):
        raise HTTPException(status_code=409, detail="ID already exists")

    # Normalize/validate certain flows server-side (multi-user safe).
    if collection == "clothesProducts":
        body_data = sanitize_json(body.data or {}) or {}
        body_data["variants"] = _clothes_validate_variants(
            body_data.get("variants", [])
        )
    elif collection == AD_CAMPAIGN_COLLECTION:
        # A generic create can only make a draft. All workflow identity,
        # review, publishing and live-Meta fields are server-controlled.
        with _ad_campaign_media_validation_slot(user):
            body_data = _prepare_ad_campaign_fields(body.data or {}, strict=False)
        body_data["schemaVersion"] = 1
        body_data["status"] = "Draft"
    elif collection == "ads":
        data_in = sanitize_json(body.data or {}) or {}
        payment_status = sanitize_str(str(data_in.get("paymentStatus") or ""))[:40]
        collection_method = sanitize_str(str(data_in.get("collectionMethod") or ""))[:40]
        # Not Paid + Driver flow must NOT create deliveries on ads (delivery is tracked on the receipt).
        if payment_status == "not_paid" and collection_method == "driver":
            data_in["deliveryPersonId"] = ""
            data_in["deliveryStatus"] = "Office"
        body_data = data_in

    # Receipt number uniqueness enforcement + temp receipt generation (server-side, multi-user safe)
    elif collection == "receipts":
        data_in = sanitize_json(body.data or {}) or {}
        validate_receipt_payment_rows(data_in)  # before a D-number is drawn

        status_in = sanitize_str(str(data_in.get("status") or ""))[:40]
        # Case variants must not dodge the destroyed-receipt rules.
        if status_in.strip().lower() == "destroyed":
            status_in = "Destroyed"
            data_in["status"] = "Destroyed"
        delivery_status_in = sanitize_str(str(data_in.get("deliveryStatus") or ""))[:40]
        delivery_person_id_in = sanitize_str(str(data_in.get("deliveryPersonId") or ""))[:80]
        status_detail_in = data_in.get("statusDetail") if isinstance(data_in.get("statusDetail"), dict) else {}
        not_paid_collection_in = sanitize_str(str((status_detail_in or {}).get("notPaidCollection") or ""))[:40]

        is_temp_delivery = bool(
            status_in == "Not Paid"
            and (not_paid_collection_in == "delivery" or delivery_status_in == "Needs Delivery")
        )

        # Enforce: temp delivery receipts must be assigned to a driver.
        if is_temp_delivery and not delivery_person_id_in:
            raise HTTPException(status_code=400, detail="deliveryPersonId is required for delivery receipts")

        temp_in = _canonical_receipt_number(data_in.get("tempReceiptNo"))

        # Server-generated temp receipt number (preferred): if not provided, generate D{n} safely.
        if is_temp_delivery and not temp_in:
            temp_in = _next_temp_delivery_receipt_no(str(user.get("id") or "system"))
            data_in["tempReceiptNo"] = temp_in
            # Keep temp delivery receipts from accidentally using temp as serial
            data_in["serialNumber"] = sanitize_str(str(data_in.get("serialNumber") or ""))[:80]
            if data_in.get("serialNumber") and str(data_in.get("serialNumber")).strip().upper().startswith("D"):
                data_in["serialNumber"] = ""
            data_in["receiptType"] = sanitize_str(str(data_in.get("receiptType") or ""))[:40] or "DELIVERY_TEMP"

        if temp_in:
            data_in["tempReceiptNo"] = temp_in
            # Temp delivery receipt format: D{n}
            if not re.fullmatch(r"D[0-9]+", temp_in):
                raise HTTPException(status_code=400, detail="Invalid tempReceiptNo (expected D{n})")
            if _temp_receipt_no_exists(temp_in):
                raise HTTPException(status_code=409, detail="tempReceiptNo already exists")

        # Validate finalReceiptNo AND serialNumber independently. Previously only
        # the first non-empty of the two was checked, so a request that sent a
        # valid finalReceiptNo alongside an invalid/duplicate serialNumber stored
        # the bad serial without any format or uniqueness check. Read fresh from
        # data_in so the temp-delivery block above (which may clear serialNumber)
        # is respected.
        _final_no = _canonical_receipt_number(data_in.get("finalReceiptNo"))
        _serial_no = _canonical_receipt_number(data_in.get("serialNumber"))
        if "finalReceiptNo" in data_in:
            data_in["finalReceiptNo"] = _final_no
        if "serialNumber" in data_in:
            data_in["serialNumber"] = _serial_no
        _serials_to_check = [_final_no]
        if _serial_no and _serial_no != _final_no:
            _serials_to_check.append(_serial_no)
        # An auto number (S/B/O/E) on an all-auto-paid receipt is not refused when taken: upsert_entity gives the next free one.
        _auto_no = _serial_no if receipt_serials.reissuable_prefix(data_in, _serial_no) else ""
        for _s in _serials_to_check:
            if not _s:
                continue
            # Allow S-prefixed auto-serial (S1, S2, S3) for LTT/Libyana/Madar, or regular digits
            if not _is_valid_serial_number(_s):
                raise HTTPException(status_code=400, detail="Invalid serialNumber (must be digits or S-prefixed like S1, S2)")
            if _s != _auto_no and _receipt_serial_exists(_s):
                raise HTTPException(status_code=409, detail="serialNumber already exists")

        # A DESTROYED receipt records ONLY its torn paper's number, forever.
        _destroyed_error = _financial_destroyed_receipt_create_error(data_in)
        if _destroyed_error:
            raise HTTPException(status_code=400, detail=_destroyed_error)
        if status_in == "Destroyed":
            data_in["isPaid"] = False
            data_in["receiptType"] = ""

        # ``payments`` is collected money. A Not Paid In-Shop receipt may
        # carry only a plan. Canonicalize the exact legacy LYD form shape and
        # reject ambiguous payment evidence before anything reaches storage.
        data_in, _ = _canonicalize_unpaid_in_shop_payment_plan(
            data_in, source="create", now_iso=_iso_utc()
        )

        # Persist server-generated/normalized fields
        body_data = data_in
    elif collection == "clothesShipments":
        body_data = sanitize_json(body.data or {}) or {}
        # Receiving is inventory-affecting and must use the transactional API.
        body_data["status"] = "Ordered"
        body_data["stockApplied"] = False
        body_data["receivedAt"] = None
    elif collection == "dollarPurchases":
        body_data = validate_dollar_purchase(body.data)
    else:
        body_data = body.data

    if collection in {"receipts", "ads"}:
        # A stale user list must not hand a new job to a deleted or non-driver account
        # (PATCH refuses the same assignment with the same text).
        _drv = sanitize_str(str((body_data or {}).get("deliveryPersonId") or "")).strip()[:80]
        if _drv and not _active_delivery_user(_drv):
            raise HTTPException(status_code=400, detail="deliveryPersonId must be an active delivery user")

    if collection == AD_CAMPAIGN_COLLECTION:
        saved = _create_ad_campaign_atomic(entity_id, body_data, user)
    elif collection in {"clothesProducts", "clothesShipments"}:
        saved = _clothes_create_inventory_entity_atomic(
            user, collection, entity_id, body_data
        )
    else:
        saved = upsert_entity(
            collection,
            entity_id,
            body_data,
            str(user.get("id") or "system"),
            create_if_missing=True,
            reject_existing=True,
            auto_serial=collection == "receipts",
        )
    replayed_create = bool(saved.pop("_replayed", False))
    if not replayed_create:
        audit(str(user.get("id")), "create", collection, entity_id, f"Created {collection} {entity_id}", {})
    return EntityResponse(**_project_entity_media_for_user(saved, user, include_media))


@app.patch("/api/collections/{collection}/{entity_id}", response_model=EntityResponse)
def update_collection_item(
    collection: str,
    entity_id: str,
    body: EntityUpdateRequest,
    request: Request,
    include_media: bool = True,
    user: dict[str, Any] = Depends(current_user),
):
    require_same_origin(request)
    _reject_non_store_collection(collection)
    _refuse_oversized_record(body.data)
    if collection in CLOTHES_BUSINESS_COLLECTIONS:
        _require_clothes_subscription(user)
    if collection == AD_CAMPAIGN_COLLECTION:
        _require_ad_maker_subscription(user)
    body.data = drop_hidden_contact_writes(collection, body.data, user_has_permission(user, "customers", "viewContacts"))
    validate_relationship_ids(sanitize_json(body.data or {}) or {})  # validate what will be stored (sanitising rewrites keys)
    if collection == "walletPaymentRequests":
        raise HTTPException(status_code=405, detail="Use /api/wallet/payment-requests")
    if collection in CLOTHES_ORDER_SERVER_CONTROLLED_COLLECTIONS:
        raise HTTPException(
            status_code=405,
            detail="Clothes orders must be changed through the transactional clothes API",
        )
    if collection in FINANCIAL_MUTATION_COLLECTIONS:
        raise HTTPException(status_code=405, detail="Financial mutation records are server-controlled")
    if collection == "dollarPurchases":
        raise HTTPException(status_code=405, detail="Dollar purchases are immutable; delete and re-create the record")
    module = _module_for_collection(collection)

    existing = get_entity(collection, entity_id)
    if not existing:
        raise HTTPException(status_code=404, detail="Not found")
    _refuse_unseen_customer_reference(user, collection, body.data, existing.get("data") or {})

    campaign_updates: dict[str, Any] | None = None
    if collection == AD_CAMPAIGN_COLLECTION:
        raw_campaign_keys = set((body.data or {}).keys()) if isinstance(body.data, dict) else set()
        if raw_campaign_keys & AD_CAMPAIGN_WORKFLOW_FIELDS:
            raise HTTPException(status_code=403, detail="Campaign workflow fields are server-controlled")
        media_guard = (
            _ad_campaign_media_validation_slot(user)
            if "creativeImages" in raw_campaign_keys
            else nullcontext()
        )
        with media_guard:
            campaign_updates = _prepare_ad_campaign_fields(
                body.data or {}, strict=False, reject_unknown=True
            )

    financial_updates = sanitize_json(body.data or {}) or {}
    require_data_url_media(COUNTED_MEDIA_FIELDS.get(collection) or (), financial_updates, existing.get("data") or {})
    if collection in {"receipts", "ads"} and "customerId" in financial_updates:
        _repointed = str(financial_updates.get("customerId") or "").strip()
        if _repointed and _repointed != str((existing.get("data") or {}).get("customerId") or "").strip():
            _refuse_deleted_customer(_repointed)
    if collection == "appSettings" and PLAN_SETTINGS_KEY in {str(financial_updates.get("settingKey") or ""), str((existing.get("data") or {}).get("settingKey") or "")}:
        raise HTTPException(status_code=405, detail="Use PUT /api/admin/subscription-plans to change plan pricing")
    if collection == "pages" and set(financial_updates) & META_PAGE_SERVER_FIELDS:
        raise HTTPException(status_code=403, detail="Meta page identity fields are server-controlled")
    if collection == "ads":
        if set(financial_updates) & META_AD_SERVER_FIELDS:
            raise HTTPException(status_code=403, detail="Meta synchronization fields are server-controlled")
        _new_customer = str(financial_updates.get("customerId") or "").strip() if "customerId" in financial_updates else ""
        if _new_customer and _new_customer != str((existing.get("data") or {}).get("customerId") or "").strip():
            _existing_ad = existing.get("data") or {}
            if _financial_receipt_ids(_existing_ad) or _existing_ad.get("companyFundingAllocations"):
                raise HTTPException(status_code=405, detail="A funded ad cannot be moved to another customer here; use the transactional ad API")
            _refuse_deleted_customer(_new_customer)
        existing_status = str((existing.get("data") or {}).get("status") or "")
        requested_status = str(financial_updates.get("status") or "")
        collection_completion = (
            set(financial_updates).issubset({"isPaid", "status", "collectionDate", "deliveryStatus", "_lastModified"})
            and financial_updates.get("isPaid") is True
            and requested_status == "Completed"
            and existing_status not in {"Stopped", "Canceled", "Completed", "Lost"}
        )
        if (set(financial_updates) & AD_FUNDING_FIELDS and not collection_completion) or requested_status == "Stopped" or (
            existing_status == "Stopped" and requested_status and requested_status != "Stopped"
        ):
            raise HTTPException(status_code=405, detail="Ad funding and stopping require the transactional ad API")
        # SECURITY: paymentStatus/collectionMethod are what the capacity readers
        # branch on. Rewriting them on a funded ad via a generic edit (with no
        # transactional capacity re-check) can zero the ad's committed receipt
        # credit, letting the same receipt money be spent twice. Any CHANGE to
        # these classification fields must go through /api/ads/mutate; an
        # unchanged echo from an ordinary edit is still allowed.
        existing_ad_data = existing.get("data") or {}
        for _classification in ("paymentStatus", "collectionMethod"):
            if _classification in financial_updates and str(
                financial_updates.get(_classification) or ""
            ) != str(existing_ad_data.get(_classification) or ""):
                raise HTTPException(
                    status_code=405,
                    detail="Ad payment classification requires the transactional ad API",
                )
        guard_meta_ad_page_link(None, existing_ad_data, financial_updates, actor=user)  # SECURITY: same page-link rule as /api/ads/mutate, no override here
    if collection == "receipts":
        old_receipt_type = str((existing.get("data") or {}).get("receiptType") or "")
        if set(financial_updates) & (RECEIPT_TRANSFER_FIELDS - {"receiptType"}):
            raise HTTPException(status_code=405, detail="Receipt transfer fields are server-controlled")
        # Any role writing the fee payer must use a valid value; readers treat
        # everything except 'shop' as the customer, so garbage would silently
        # hide a real shop-covered loss.
        if "deliveryFeePaidBy" in financial_updates:
            _fee_payer_in = str(financial_updates.get("deliveryFeePaidBy") or "").strip().lower()
            if _fee_payer_in not in _DELIVERY_FEE_PAYERS:
                raise HTTPException(status_code=400, detail="deliveryFeePaidBy must be 'customer' or 'shop'")
        if "receiptType" in financial_updates and (
            old_receipt_type == "TRANSFER_IN"
            or str(financial_updates.get("receiptType") or "") != old_receipt_type
        ):
            raise HTTPException(status_code=405, detail="Receipt type is server-controlled")

    if collection == "clothesShipments":
        shipment_updates = sanitize_json(body.data or {}) or {}
        if set(shipment_updates) & {"status", "stockApplied", "receivedAt"}:
            raise HTTPException(
                status_code=405,
                detail="Shipment status must be changed through the transactional clothes API",
            )
        shipment_data = existing.get("data") or {}
        if str(shipment_data.get("status") or "") == "Received" or shipment_data.get("stockApplied") is True:
            raise HTTPException(status_code=409, detail="A received shipment cannot be edited")

    # The wallet is an append-only ledger.  Admins correct mistakes with the
    # reversal endpoint; nobody may rewrite a posted historical row.
    if collection == "walletTransactions":
        raise HTTPException(status_code=405, detail="Wallet transactions are immutable; create a reversal")
    if collection == "walletPaymentRequests":
        raise HTTPException(status_code=405, detail="Payment requests change only through /api/wallet/payment-requests")

    role_lower = str(user.get("role") or "").lower()
    if role_lower == "delivery" and collection == "customers":
        _enforce_delivery_role_write_scope(user, collection, existing)
    admin_completion = is_admin_receipt_completion(role_lower, collection, sanitize_json(body.data or {}) or {}, existing)
    if (role_lower == "delivery" or admin_completion) and collection in {"ads", "receipts"}:  # delivery: own assignments only; admin: verified completion entry
        data = existing.get("data") or {}
        if role_lower == "delivery" and str(data.get("deliveryPersonId") or "") != str(user.get("id") or ""):
            raise HTTPException(status_code=403, detail="Forbidden")

        updates = sanitize_json(body.data or {}) or {}
        submitted_keys = set(updates.keys())
        # Remove protected keys + disallow reassignment
        for k in ["id", "_created", "createdBy", "createdAt", "creatorId", "deliveryPersonId"]:
            updates.pop(k, None)
        delivery_workflow.refuse_unknown_status(updates)  # "" / null skipped every "if desired and ..." check below

        if collection == "ads":
            if submitted_keys & (_DELIVERY_PAYMENT_FIELDS | {"isReceivedInOffice", "receivedInOfficeAt"}):
                raise HTTPException(
                    status_code=403,
                    detail="Delivery users cannot change payment or office-handover fields",
                )
            allowed_fields = {
                "deliveryStatus",
                "acceptedDate",
                # cancellation
                "deliveryCancelReason",
                "deliveryCancelledAt",
                "deliveryCancelledBy",
                # history (client-maintained)
                "deliveryHistory",
            }
            updates = {k: v for k, v in updates.items() if k in allowed_fields}
            if not updates:
                raise HTTPException(status_code=400, detail="No allowed fields to update")

            desired = str(updates.get("deliveryStatus") or "").strip()
            now = now_ms()
            current_status = str(data.get("deliveryStatus") or "").strip()
            if desired and desired == current_status:
                raise HTTPException(status_code=409, detail=f"Delivery is already '{current_status}'")
            # A finished job is final for its driver (owner decision 2026-11-16). A PATCH that sent no
            # status skipped every terminal-state check, so the trail (deliveryHistory), the driver's
            # notes and ownerCoveredExtraFee of a Delivered or Canceled job could be rewritten later.
            if not desired and current_status in {"Delivered", "Canceled"}:
                raise HTTPException(status_code=409, detail=f"This delivery job is '{current_status}' and can no longer be changed")
            if "acceptedDate" in submitted_keys and desired != "In Progress":
                raise HTTPException(status_code=403, detail="acceptedDate is server-controlled")
            if submitted_keys & {"deliveryCancelReason", "deliveryCancelledAt", "deliveryCancelledBy"} and desired != "Canceled":
                raise HTTPException(status_code=403, detail="Cancellation metadata requires a Canceled transition")
            if desired == "In Progress":
                updates["acceptedDate"] = _iso_utc()

            # SECURITY: ad deliveries are intentionally proof-less (the driver
            # legitimately sets isPaid/status via the collection flow, so those
            # fields stay writable — unlike receipts). But a terminal delivery
            # state must be final: a delivery-role user must NOT be able to move
            # an ad OUT of 'Delivered' or 'Canceled' (the receipts branch already
            # enforces this). This blocks re-opening a completed/cancelled ad
            # delivery without touching any legitimate forward flow.
            if desired and desired != current_status and current_status in {"Delivered", "Canceled"}:
                raise HTTPException(
                    status_code=400,
                    detail=f"Cannot change delivery status from '{current_status}' - this is a terminal state",
                )

            valid_ad_transitions = {
                "": {"Needs Delivery", "In Progress"},
                "Needs Delivery": {"In Progress", "Canceled"},
                "In Progress": {"Delivered", "Canceled"},
                "Delivered": set(),
                "Canceled": set(),
            }
            if desired and desired != current_status and desired not in valid_ad_transitions.get(current_status, set()):
                raise HTTPException(status_code=400, detail="Invalid ad delivery status transition")
            if desired == "Delivered" and data.get("isPaid") is not True:
                raise HTTPException(
                    status_code=400,
                    detail="Ad payment must be confirmed by an authorized office workflow before delivery completion",
                )

            if desired == "Canceled":
                reason = sanitize_str(str(updates.get("deliveryCancelReason") or ""))[:500]
                if not reason:
                    raise HTTPException(status_code=400, detail="deliveryCancelReason is required")
                updates["deliveryCancelReason"] = reason
                updates["deliveryCancelledAt"] = _iso_utc()  # server clock and actor, never the client's (as the grant path)
                updates["deliveryCancelledBy"] = sanitize_str(str(user.get("id") or ""))[:80]

        if collection == "receipts":
            if submitted_keys & {"isReceivedInOffice", "receivedInOfficeAt", "officeHandover", "officeHandoverAt"}:
                raise HTTPException(status_code=403, detail="Drivers cannot mark office handover")
            submitted_status = str(updates.get("deliveryStatus") or "").strip()
            if submitted_status != "Delivered" and submitted_keys & _DELIVERY_PAYMENT_FIELDS:
                raise HTTPException(
                    status_code=403,
                    detail="Settlement fields are only accepted during verified delivery completion",
                )
            # Delivery receipts: strict confirmation flow on DELIVERED.
            allowed_fields = {
                # existing delivery fields
                "deliveryStatus",
                "acceptedDate",
                "isReceivedInOffice",
                # driver completion inputs
                "finalReceiptNo",
                "serialNumber",
                "receiptImage",
                "photos",
                "amountCollectedFromCustomer",
                "actualDeliveryFeeCollected",
                "deliveryFeeCollected",
                # Who paid the fee: 'customer' (default) or 'shop' (owner-covered
                # loss). Validated + defaulted in the Delivered computation below.
                "deliveryFeePaidBy",
                "driverNotes",
                # How the collected money + fee were paid (split-payment rows, same shape
                # a receipt stores). Descriptive only: the authoritative amount is still
                # computed server-side from amountCollectedFromCustomer, so these cannot
                # forge money. Gated to the Delivered transition via SETTLEMENT_FIELDS.
                "payments",
                "deliveryFeePayments",
                "paymentMethod",
                # cancellation
                "deliveryCancelReason",
                "deliveryCancelledAt",
                "deliveryCancelledBy",
                # history (client-maintained)
                "deliveryHistory",
                # payment status (required for marking delivered)
                "status",
                "isPaid",
                "collectionDate",
                # computed fields (server may override, but allow client to send)
                "paymentResult",
                "overpaidAmount",
                "remainingDue",
                "feeDifferenceStatus",
                "feeDiff",
                "ownerCoveredExtraFee",
                "ownerCoveredNotes",  # never debtAmountLocal/USD: a client debt survived on office-paid receipts
                "amountLocal",
                "amountUSD",
                "deliveredAt",
            }
            updates = {k: v for k, v in updates.items() if k in allowed_fields}
            if not updates:
                raise HTTPException(status_code=400, detail="No allowed fields to update")

            def _as_float(v: Any) -> Optional[float]:
                if v is None:
                    return None
                if isinstance(v, (int, float)):
                    return float(v)
                s = str(v).strip()
                if not s:
                    return None
                try:
                    return float(s)
                except Exception:
                    return None

            desired = str(updates.get("deliveryStatus") or "").strip()
            now = now_ms()
            current_status = str(data.get("deliveryStatus") or "").strip()
            if desired and desired == current_status:
                raise HTTPException(status_code=409, detail=f"Delivery is already '{current_status}'")
            # A finished job is final for its driver (owner decision 2026-11-16). A PATCH that sent no
            # status skipped every terminal-state check, so the trail (deliveryHistory), the driver's
            # notes and ownerCoveredExtraFee of a Delivered or Canceled job could be rewritten later.
            if not desired and current_status in {"Delivered", "Canceled"}:
                raise HTTPException(status_code=409, detail=f"This delivery job is '{current_status}' and can no longer be changed")
            if "acceptedDate" in submitted_keys and desired != "In Progress":
                raise HTTPException(status_code=403, detail="acceptedDate is server-controlled")
            if submitted_keys & {"deliveryCancelReason", "deliveryCancelledAt", "deliveryCancelledBy"} and desired != "Canceled":
                raise HTTPException(status_code=403, detail="Cancellation metadata requires a Canceled transition")
            if desired == "In Progress":
                updates["acceptedDate"] = _iso_utc()

            # SECURITY: payment/settlement and server-computed fields may ONLY
            # be written by the server's Delivered-confirmation computation
            # below. Otherwise a driver could PATCH e.g. status=Paid,
            # amountUSD=999999 on a non-Delivered update and bypass every
            # verification (finding: delivery-role settlement bypass). Strip
            # them from any update that is not a Delivered transition.
            SETTLEMENT_FIELDS = {
                "status", "isPaid", "collectionDate",
                "paymentResult", "overpaidAmount", "remainingDue",
                "feeDifferenceStatus", "feeDiff",
                "debtAmountLocal", "debtAmountUSD",
                "amountLocal", "amountUSD", "deliveredAt",
                "finalReceiptNo", "serialNumber",
                # Proof + collected-amount inputs: these are the settlement
                # EVIDENCE. They may only be written as part of the server's
                # Delivered-confirmation computation below. Otherwise a driver
                # could PATCH a receipt that is already Delivered (desired == "",
                # so the transition check is skipped) with a smaller
                # amountCollectedFromCustomer and a swapped proof photo, falsifying
                # what they collected. Strip them from any non-Delivered update.
                "amountCollectedFromCustomer",
                "actualDeliveryFeeCollected",
                "deliveryFeeCollected",
                "deliveryFeePaidBy",
                "receiptImage",
                "photos",
                # The payment-method breakdown is settlement evidence too.
                "payments",
                "deliveryFeePayments",
                "paymentMethod",
            }
            if desired != "Delivered":
                for _f in SETTLEMENT_FIELDS:
                    updates.pop(_f, None)

            # Validate delivery status transitions
            VALID_TRANSITIONS = {
                "": {"Needs Delivery", "In Progress", "Office"},  # Initial state
                "Office": {"Needs Delivery", "In Progress"},
                "Needs Delivery": {"In Progress", "Canceled"},
                "In Progress": {"Delivered", "Canceled"},
                "Delivered": set(),  # Terminal state - no transitions allowed
                "Canceled": set(),   # Terminal state - no transitions allowed
            }

            if desired and desired != current_status:
                allowed = VALID_TRANSITIONS.get(current_status, set())
                if admin_completion and current_status in {"Needs Delivery", "Office", ""}:
                    allowed = allowed | {"Delivered"}  # admin may record a completion the driver never accepted in-app
                if desired not in allowed:
                    if current_status in {"Delivered", "Canceled"}:
                        raise HTTPException(
                            status_code=400,
                            detail=f"Cannot change status from '{current_status}' - this is a terminal state"
                        )
                    raise HTTPException(
                        status_code=400,
                        detail=f"Invalid status transition from '{current_status}' to '{desired}'. Allowed: {', '.join(allowed) if allowed else 'none'}"
                    )

            if desired == "Delivered":
                # SECURITY: a finalized delivery is TERMINAL. The transition
                # check above only fires when desired != current_status, so a
                # Delivered->Delivered no-op slipped through and re-ran this
                # settlement computation — letting the assigned driver rewrite
                # amountCollectedFromCustomer, amountUSD, status and the proof
                # image on an already-completed delivery (even down to 0,
                # pocketing the cash). Block re-settlement of a receipt that is
                # already Delivered or Canceled. A legitimate first-time
                # In Progress -> Delivered has current_status 'In Progress' and
                # passes; a driver's office-handover update (isReceivedInOffice,
                # desired == "") never enters this block.
                if current_status in {"Delivered", "Canceled"}:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Receipt delivery is already finalized ('{current_status}') and cannot be re-settled",
                    )
                # Required fields (driver must confirm)
                final_no = _canonical_receipt_number(
                    updates.get("finalReceiptNo") or updates.get("serialNumber")
                )
                if not final_no:
                    raise HTTPException(status_code=400, detail="finalReceiptNo is required")
                # Allow S-prefixed auto-serial (S1, S2, S3) for LTT/Libyana/Madar, or regular digits
                if not _is_valid_serial_number(final_no):
                    raise HTTPException(status_code=400, detail="finalReceiptNo must be digits (no leading 0) or S-prefixed (S1, S2)")
                if _receipt_serial_exists(final_no, exclude_id=entity_id):
                    raise HTTPException(status_code=409, detail="finalReceiptNo already exists")

                receipt_image = str(updates.get("receiptImage") or data.get("receiptImage") or "").strip()
                if not receipt_image:
                    raise HTTPException(status_code=400, detail="receiptImage is required")

                # Judge what was SENT. sanitize_json has already turned a negative number into 0, and
                # float() reads "nan", "inf" and true: the job was completed as "collected 0" (or 1),
                # and Delivered is final for the driver. A proof "photo" that is a number passed too.
                # Owner decision 2026-11-16: a negative amount is refused, not stored as 0.
                _sent_body = body.data if isinstance(body.data, dict) else {}
                if _sent_body.get("receiptImage") is not None and not isinstance(_sent_body.get("receiptImage"), str):
                    raise HTTPException(status_code=400, detail="receiptImage must be a photo")
                for _money_key in ("amountCollectedFromCustomer", "actualDeliveryFeeCollected", "deliveryFeeCollected"):
                    _sent = _sent_body.get(_money_key)
                    if _sent is None or (isinstance(_sent, str) and not _sent.strip()):
                        continue
                    try:
                        _number = None if isinstance(_sent, bool) else float(_sent if isinstance(_sent, (int, float)) else str(_sent).strip())
                    except (TypeError, ValueError, OverflowError):
                        _number = None
                    if _number is None or not math.isfinite(_number) or _number < 0:
                        raise HTTPException(status_code=400, detail=f"{_money_key} must be a number that is 0 or more")

                amt_collected = _as_float(updates.get("amountCollectedFromCustomer"))
                if amt_collected is None:
                    raise HTTPException(status_code=400, detail="amountCollectedFromCustomer is required")
                if amt_collected < 0:
                    raise HTTPException(status_code=400, detail="amountCollectedFromCustomer must be >= 0")

                fee_collected = _as_float(updates.get("actualDeliveryFeeCollected"))
                if fee_collected is None:
                    fee_collected = _as_float(updates.get("deliveryFeeCollected"))
                if fee_collected is None:
                    raise HTTPException(status_code=400, detail="actualDeliveryFeeCollected is required")
                if fee_collected < 0:
                    raise HTTPException(status_code=400, detail="actualDeliveryFeeCollected must be >= 0")

                # Who paid the fee. Absent/blank (old clients) defaults to
                # 'customer' — the historical implicit behaviour; anything else
                # must be exactly 'customer' or 'shop'.
                fee_paid_by_raw = updates.get("deliveryFeePaidBy")
                if fee_paid_by_raw is None or str(fee_paid_by_raw).strip() == "":
                    fee_paid_by = str(data.get("deliveryFeePaidBy") or "").strip().lower() or "customer"
                else:
                    fee_paid_by = str(fee_paid_by_raw).strip().lower()
                if fee_paid_by not in _DELIVERY_FEE_PAYERS:
                    raise HTTPException(status_code=400, detail="deliveryFeePaidBy must be 'customer' or 'shop'")

                # Preserve debt baseline (what customer SHOULD pay): server-owned, never the client's figure
                debt_local = _as_float(data.get("debtAmountLocal"))
                if debt_local is None:
                    debt_local = _as_float(data.get("amountLocal")) or 0.0
                    updates["debtAmountLocal"] = float(debt_local)
                debt_usd = _as_float(data.get("debtAmountUSD"))
                if debt_usd is None:
                    debt_usd = _as_float(data.get("amountUSD")) or 0.0
                    updates["debtAmountUSD"] = float(debt_usd)

                # The authoritative overpayment guard runs again inside
                # _financial_patch_receipt_atomic after locking the receipt and
                # deriving any zero-value D-receipt target from current linked
                # ads. A pre-lock check against the stored zero would reject a
                # legitimate large collection before that target can be seen.

                # Compute debt comparison
                diff = float(amt_collected) - float(debt_local or 0.0)
                if abs(diff) < 1e-9:
                    payment_result = "PAID_EXACT"
                    overpaid = 0.0
                    remaining_due = 0.0
                elif diff > 0:
                    payment_result = "OVERPAID"
                    overpaid = float(diff)
                    remaining_due = 0.0
                else:
                    payment_result = "UNDERPAID"
                    overpaid = 0.0
                    remaining_due = float(abs(diff))

                # Fee comparison (quoted vs actual)
                quoted_fee = _as_float(data.get("quotedDeliveryFee")) or 0.0
                fee_diff = float(fee_collected) - float(quoted_fee)
                if abs(fee_diff) < 1e-9:
                    fee_status = "SAME"
                elif fee_diff < 0:
                    fee_status = "LOWER"
                else:
                    fee_status = "HIGHER"

                # Server-truth fields
                updates["finalReceiptNo"] = final_no
                updates["serialNumber"] = final_no
                updates["receiptImage"] = receipt_image
                updates["amountCollectedFromCustomer"] = float(amt_collected)
                updates["actualDeliveryFeeCollected"] = float(fee_collected)
                updates["deliveryFeeCollected"] = float(fee_collected)
                updates["deliveryFeePaidBy"] = fee_paid_by
                updates["paymentResult"] = payment_result
                updates["overpaidAmount"] = overpaid
                updates["remainingDue"] = remaining_due
                updates["feeDifferenceStatus"] = fee_status
                updates["feeDiff"] = fee_diff
                updates["deliveredAt"] = _iso_utc()  # server clock, never the phone's: it dates the collected cash
                updates.pop("collectionDate", None)

                # Revenue: delivery fee is NOT business revenue. Only amountCollectedFromCustomer counts.
                updates["amountLocal"] = float(amt_collected)
                # LYD -> USD only through a trusted rate (never the 0.001 sentinel: 500 LYD -> $500,000),
                # else the receipt's own debt baseline, else the USD debt itself.
                ex_rate = _as_float(data.get("exchangeRate"))
                trusted_rate = ex_rate if (ex_rate is not None and ex_rate > MIN_EXCHANGE_RATE) else None
                if trusted_rate is None and debt_local and debt_usd and debt_local > 0 and debt_usd > 0:
                    trusted_rate = float(debt_local) / float(debt_usd)
                if trusted_rate and trusted_rate > 0:
                    updates["amountUSD"] = float(amt_collected) / float(trusted_rate)
                else:
                    # No usable rate at all: use the USD debt baseline (0 if none),
                    # never raw LYD misrepresented as USD.
                    updates["amountUSD"] = float(debt_usd or 0.0)

                # Payment status based on remaining due
                if remaining_due <= 1e-9:
                    updates["status"] = "Paid"
                    updates["isPaid"] = True
                else:
                    updates["status"] = "Not Paid"
                    updates["isPaid"] = False
                if _receipt_paid_before_completion(data):  # the completion truth skips on this same rule (either flag)
                    for _k in ("amountCollectedFromCustomer", "paymentResult", "overpaidAmount", "remainingDue", "amountLocal", "amountUSD", "status", "isPaid", "payments", "paymentMethod"):
                        updates.pop(_k, None)  # paid in the office before the run: proof and fee fields stand, the settled money (and its payment rows) does not move
                    updates["amountCollectedFromCustomer"] = 0.0  # the office holds it, not the driver (screens fell back to amountLocal); completion truth stays skipped

            if desired == "Canceled":
                reason = sanitize_str(str(updates.get("deliveryCancelReason") or ""))[:500]
                if not reason:
                    raise HTTPException(status_code=400, detail="deliveryCancelReason is required")
                updates["deliveryCancelReason"] = reason
                updates["deliveryCancelledAt"] = _iso_utc()  # server clock and actor, never the client's (as the grant path)
                updates["deliveryCancelledBy"] = sanitize_str(str(user.get("id") or ""))[:80]

        if collection == "receipts":
            saved, _updated_ads, _replayed = _financial_patch_receipt_atomic(
                user, entity_id, updates, body.expectedLastModified,
                completion_recorded_by=(str(user.get("id") or "") if admin_completion else None),
            )
        else:
            saved = patch_entity(
                collection,
                entity_id,
                updates,
                str(user.get("id") or "system"),
                expected_last_modified=body.expectedLastModified,
                ad_photo_actor=user,
            )
        audit(str(user.get("id")), "update", collection, entity_id, f"Updated {collection} {entity_id} " + ("(admin delivery completion)" if admin_completion else "(delivery)"), {})
        return EntityResponse(**_project_entity_media_for_user(saved, user, include_media))

    # Subscription history is server-controlled.  Every role, including
    # Admin, may only perform an active -> canceled transition; identity,
    # service, price, payment and expiry history cannot be rewritten.
    if collection == "serviceSubscriptions":
        _uid = str(user.get("id") or "")
        _updates = sanitize_json(body.data or {}) or {}
        _allowed_keys = {"status", "canceledAt", "cancelledAt", "expiresAt", "_lastModified"}
        if (set(_updates.keys()) - _allowed_keys) or str(_updates.get("status") or "") != "canceled":
            raise HTTPException(status_code=403, detail="Only subscription cancellation is allowed")
        saved = _subscription_cancel_atomic(user, entity_id, body.expectedLastModified)
        audit(_uid, "update", collection, entity_id, f"Canceled subscription {entity_id}", {})
        return EntityResponse(**_project_entity_media_for_user(saved, user, include_media))  # P1-05: not the buyer's staff id

    creator = existing.get("createdBy") or (existing.get("data") or {}).get("createdBy") or (existing.get("data") or {}).get("creatorId")
    delivery_grant_patch = False
    grant_echo_fields = None  # set when only a narrow grant authorized this PATCH
    if not user_has_permission(user, module, _action_for_collection(collection, "edit"), record_creator_id=str(creator or "")):
        _dw_updates = sanitize_json(body.data or {}) or {}
        _dw_keys = set(_dw_updates.keys())
        # A receipts PATCH that touches ONLY the collection-tracking fields is
        # authorized by receipts.markCollected (the client offers a standalone
        # "Mark Collected" capability), mirroring the deliveries.* bypass. It
        # flows through the normal receipts path (delivery_grant_patch stays
        # False), which persists collected* the same as a full receipts.edit.
        _mark_collected_patch = (
            collection == "receipts"
            and bool(_dw_keys - {"_lastModified"})
            and _dw_keys.issubset(_RECEIPT_COLLECTION_FIELDS)
            and user_has_permission(user, "receipts", "markCollected", record_creator_id=str(creator or ""))
        )
        # Delivery-workflow PATCHes (assign/accept/complete/collect) are also
        # authorized by the deliveries.* permission group.
        _delivery_ok = collection in {"ads", "receipts"} and _delivery_patch_allowed(user, existing, _dw_updates)
        if not _mark_collected_patch and not _delivery_ok:
            raise HTTPException(status_code=403, detail="Forbidden")
        delivery_grant_patch = _delivery_ok
        if _delivery_ok and body.expectedLastModified is None:  # no version sent: pin the row these checks read, so the atomic write 409s if the job moved since
            body.expectedLastModified = int(existing.get("lastModified") or 0)
        grant_echo_fields = _DELIVERY_WORKFLOW_FIELDS if _delivery_ok else _RECEIPT_COLLECTION_FIELDS

    if collection in {"ads", "receipts"} and not delivery_grant_patch and role_lower != "delivery":
        # An edit grant is not a way around the delivery workflow: a finished
        # (Delivered/Canceled) job cannot be handed back to a driver, and an
        # accepted job cannot be moved backwards (admins included, as on /settle).
        # Office edits that end the workflow (paid in the office, refund, cancel) stay allowed.
        _status_updates = sanitize_json(body.data or {}) or {}
        _existing_data = existing.get("data") or {}
        _current_status = str(_existing_data.get("deliveryStatus") or "").strip()
        _next_status = str(_status_updates.get("deliveryStatus") or "").strip()
        if "deliveryStatus" in _status_updates and _next_status != _current_status:
            # An empty value or a different spelling would revive the job on the driver's
            # list; an unchanged legacy value (re-sent by an ad edit) is left alone.
            delivery_workflow.refuse_unknown_status(_status_updates)
            _allowed_next = delivery_workflow.STAFF_ALLOWED_NEXT.get(_current_status)  # shared with /settle and /unsettle
            _staff_refused = role_lower != "admin" and _allowed_next is not None and _next_status not in _allowed_next
            if _staff_refused or (_current_status, _next_status) == ("In Progress", "Needs Delivery"):
                _delivery_change = any(
                    key in _status_updates and _status_updates.get(key) != _existing_data.get(key)
                    for key in ("deliveryPersonId", "statusDetail", "isReceivedInOffice")
                )
                if len(set(_status_updates) - {"_lastModified"}) > 1 and not _delivery_change and isinstance(body.data, dict):
                    # A mixed edit (phone, notes, amounts...) from an older app build that
                    # re-derives deliveryStatus on every save: keep the stored status. An
                    # edit that also re-points the job (driver, collection method) is refused.
                    body.data.pop("deliveryStatus", None)
                elif _staff_refused:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Cannot change status from '{_current_status}' to '{_next_status}' - a delivery job cannot be reopened or moved backwards",
                    )
                else:  # an admin re-queueing an accepted job: /settle's refusal and text
                    delivery_workflow.refuse_regression(_existing_data, {"deliveryStatus": _next_status}, role_lower, active_driver=_active_delivery_user)

    if collection in {"ads", "receipts"} and not delivery_grant_patch and role_lower != "delivery":
        _driver_updates = sanitize_json(body.data or {}) or {}
        if "deliveryPersonId" in _driver_updates:
            _new_driver = str(_driver_updates.get("deliveryPersonId") or "").strip()
            _old_driver = str((existing.get("data") or {}).get("deliveryPersonId") or "").strip()
            # The delivery-workflow path insists on a real, active driver; a
            # plain edit grant must not be a way to hand a job to anyone.
            if _new_driver and _new_driver != _old_driver and str((existing.get("data") or {}).get("deliveryStatus") or "") in {"Delivered", "Canceled"}:
                raise HTTPException(status_code=409, detail="A finished delivery job keeps its driver")  # its cash and proof belong to that driver
            if _new_driver and _new_driver != _old_driver and not _active_delivery_user(_new_driver):
                raise HTTPException(status_code=400, detail="deliveryPersonId must be an active delivery user")

    if collection == AD_CAMPAIGN_COLLECTION:
        # The same rule as the GET above: a customer's private editable draft does not exist
        # for staff. An "edit" grant used to overwrite it and get the full record back.
        if (
            str(user.get("role") or "").lower() != "admin"
            and str(creator or "") != str(user.get("id") or "")
            and str((existing.get("data") or {}).get("status") or "Draft") not in {"Submitted", "Approved", "Rejected", "Stopped"}
        ):
            raise HTTPException(status_code=404, detail="Not found")
        # Ads Studio uses a status machine (Draft -> Submitted -> Reviewed).
        # Requiring the version makes the later atomic patch_entity check close
        # the race where a draft could be submitted/reviewed after this status
        # read but before its content update was written.
        if body.expectedLastModified is None:
            raise HTTPException(
                status_code=409,
                detail="expectedLastModified is required for campaign updates",
            )
        current_campaign = existing.get("data") or {}
        current_version = int(existing.get("lastModified") or current_campaign.get("_lastModified") or 0)
        if (
            body.expectedLastModified is not None
            and current_version != int(body.expectedLastModified)
            and campaign_updates
            and all(current_campaign.get(key) == value for key, value in campaign_updates.items())
        ):
            # PATCH is retried after response loss. If every requested field is
            # already authoritative, return the current row instead of telling
            # the user that their successfully-saved draft failed.
            return EntityResponse(
                **_project_entity_media_for_user(existing, user, False)
            )
        _enforce_ad_campaign_mutation_rate(user)
        current_status = str(current_campaign.get("status") or "Draft")
        if current_status not in AD_CAMPAIGN_EDITABLE_STATUSES:
            raise HTTPException(
                status_code=409,
                detail="Only Draft or Changes Requested campaigns can be edited",
            )
        merged_campaign = {
            key: current_campaign[key]
            for key in AD_CAMPAIGN_ALLOWED_FIELDS
            if key in current_campaign
        }
        merged_campaign.update(campaign_updates or {})
        validated_campaign = _prepare_ad_campaign_fields(
            merged_campaign, strict=False, trusted_media=True
        )
        body.data.clear()
        body.data.update(validated_campaign)

    if delivery_grant_patch:
        # Client clocks/identities/history are not workflow evidence: the
        # server writes them (delivery_workflow.normalize_grant_updates).
        normalized_delivery_updates = delivery_workflow.normalize_grant_updates(
            user, existing, sanitize_json(body.data or {}) or {},
            collection=collection, now_iso=_iso_utc(), sanitize=sanitize_str,
        )
        body.data.clear()
        body.data.update(normalized_delivery_updates)

    # Strict rule: temp delivery receipts can only be marked DELIVERED by the assigned delivery user.
    if collection == "receipts":
        updates_in = sanitize_json(body.data or {}) or {}
        desired_delivery_status = str(updates_in.get("deliveryStatus") or "").strip()
        if desired_delivery_status == "Delivered":
            data0 = existing.get("data") or {}
            # Only a real transition: the form echoes a finished job's stored "Delivered" (same rule as /settle).
            if str(data0.get("tempReceiptNo") or "").strip() and str(data0.get("deliveryStatus") or "").strip() != "Delivered":
                raise HTTPException(status_code=403, detail="Only the assigned delivery user or an admin can mark this receipt delivered")

    # Receipt number uniqueness enforcement (server-side, multi-user safe)
    if collection == "receipts":
        updates_in = sanitize_json(body.data or {}) or {}
        temp_in = _canonical_receipt_number(updates_in.get("tempReceiptNo"))

        if temp_in:
            if not re.fullmatch(r"D[0-9]+", temp_in):
                raise HTTPException(status_code=400, detail="Invalid tempReceiptNo (expected D{n})")
            if _temp_receipt_no_exists(temp_in, exclude_id=entity_id):
                raise HTTPException(status_code=409, detail="tempReceiptNo already exists")
        # An office Not Paid receipt switched to Delivery becomes a live job: give it its
        # D-number here (as create and /unsettle do), or the verified-completion guards
        # keyed on tempReceiptNo never see it.
        _d0, _sd = existing.get("data") or {}, updates_in.get("statusDetail")
        if (not delivery_grant_patch and not temp_in and not _canonical_receipt_number(_d0.get("tempReceiptNo"))
                and str(updates_in.get("status", _d0.get("status")) or "") == "Not Paid" and isinstance(_sd, dict)
                and str(_sd.get("notPaidCollection") or "").strip().lower() == "delivery"):
            body.data["tempReceiptNo"] = _next_temp_delivery_receipt_no(str(user.get("id") or "system"))

        # Validate finalReceiptNo AND serialNumber independently (see create path).
        _final_no = _canonical_receipt_number(updates_in.get("finalReceiptNo"))
        _serial_no = _canonical_receipt_number(updates_in.get("serialNumber"))
        _serials_to_check = [_final_no]
        if _serial_no and _serial_no != _final_no:
            _serials_to_check.append(_serial_no)
        _auto_no = _serial_no if (_serial_no not in _receipt_number_keys(_d0)  # a NEW auto number: re-issued if taken
                                  and receipt_serials.reissuable_prefix({**_d0, **updates_in}, _serial_no)) else ""
        for _s in _serials_to_check:
            if not _s:
                continue
            # Allow S-prefixed auto-serial (S1, S2, S3) for LTT/Libyana/Madar, or regular digits
            if not _is_valid_serial_number(_s):
                raise HTTPException(status_code=400, detail="Invalid serialNumber (must be digits or S-prefixed like S1, S2)")
            if _s != _auto_no and _receipt_serial_exists(_s, exclude_id=entity_id):
                raise HTTPException(status_code=409, detail="serialNumber already exists")

    # Enforce: Ads must NOT create deliveries in the Not Paid + Driver receipt-linked flow.
    updates_to_save: dict[str, Any] = body.data
    if collection == "ads":
        upd = sanitize_json(body.data or {}) or {}
        data0 = existing.get("data") or {}
        merged: dict[str, Any] = {}
        if isinstance(data0, dict):
            merged.update(data0)
        if isinstance(upd, dict):
            merged.update(upd)
        payment_status = sanitize_str(str(merged.get("paymentStatus") or ""))[:40]
        collection_method = sanitize_str(str(merged.get("collectionMethod") or ""))[:40]
        if payment_status == "not_paid" and collection_method == "driver":
            upd["deliveryPersonId"] = ""
            upd["deliveryStatus"] = "Office"
            updates_to_save = upd

    if collection == "clothesProducts":
        saved = _clothes_patch_product_atomic(
            user, entity_id, updates_to_save, body.expectedLastModified
        )
    elif collection == "clothesShipments":
        saved = _clothes_patch_shipment_atomic(
            user, entity_id, updates_to_save, body.expectedLastModified
        )
    elif collection == "receipts":
        saved, _updated_ads, _replayed = _financial_patch_receipt_atomic(
            user, entity_id, updates_to_save, body.expectedLastModified,
            hidden_contacts=not user_has_permission(user, "customers", "viewContacts"),
            auto_serial=True, keep_collected_money=True,
        )
    else:
        saved = patch_entity(
            collection,
            entity_id,
            updates_to_save,
            str(user.get("id") or "system"),
            expected_last_modified=body.expectedLastModified,
            ad_photo_actor=user,
            additive_contacts=not user_has_permission(user, "customers", "viewContacts"),
        )
    audit(str(user.get("id")), "update", collection, entity_id, f"Updated {collection} {entity_id}", {})
    if grant_echo_fields is not None and not user_has_permission(user, module, _action_for_collection(collection, "view"), record_creator_id=str(creator or "")):
        return EntityResponse(**delivery_workflow.grant_echo(saved, grant_echo_fields))  # no amounts, customer or payments
    return EntityResponse(**_project_entity_media_for_user(saved, user, include_media))


@app.put("/api/admin/collections/{collection}/{entity_id}/restore", response_model=EntityResponse)
def admin_restore_collection_item(
    collection: str,
    entity_id: str,
    body: AdminRestoreEntityRequest,
    request: Request,
    admin: dict[str, Any] = Depends(require_admin),
):
    """
    Deterministic admin-only restore/replace for a single entity.

    Why this exists:
    - PATCH merges and cannot remove keys => not a perfect restore.
    - POST always sets created_by to the current user => breaks ownership on fresh restores.

    This endpoint lets the backup/restore flow write the record exactly, including:
    createdAt/createdBy and deleted flag.

    SYNC FIX: lastModified is now ALWAYS stamped with the restore time (the
    body's value is accepted but ignored). Restoring with the backup's old
    last_modified put the row BELOW every online device's delta-sync cursor,
    so other devices received the import's deletions but never the restored
    data until a full reload.
    """
    require_same_origin(request)
    validate_relationship_ids(sanitize_json(body.data or {}) or {})  # validate what will be stored (sanitising rewrites keys)

    entity_type = sanitize_str(collection)[:40]
    ent_id = validate_entity_id(entity_id)
    if not entity_type:
        raise HTTPException(status_code=400, detail="Invalid entity type/id")
    # The same refusal as the bulk import: records only their own routes may write (accounts, Studio,
    # Social, campaign requests, Meta sync state). A restore of "users" wrote a shadow row of that type.
    if entity_type in _NON_STORE_COLLECTIONS or entity_type == AD_CAMPAIGN_COLLECTION or re.fullmatch(r"meta[A-Za-z]*State", entity_type):
        raise HTTPException(status_code=405, detail=f"'{entity_type}' cannot be restored through the online API")
    if entity_type in PERSONAL_SCOPED_COLLECTIONS:
        raise HTTPException(
            status_code=405,
            detail="Wallet and subscription history cannot be restored through the online API",
        )
    if entity_type in GENERIC_RESTORE_BLOCKED_COLLECTIONS or entity_type in FINANCIAL_MUTATION_COLLECTIONS:
        raise HTTPException(
            status_code=405,
            detail="This record has cross-record side effects and requires a dedicated transactional restore",
        )

    # Desired metadata (optional, but recommended for perfect restores).
    # body.lastModified is accepted for backward compatibility but ignored —
    # the restore time is stamped instead (see docstring).
    deleted = bool(body.deleted) if body.deleted is not None else False
    created_at_in = body.createdAt

    created_by_in = None
    if body.createdBy is not None:
        created_by_in = sanitize_str(str(body.createdBy or ""))[:80] or None

    # Sanitize record body
    data = sanitize_json(body.data or {}) or {}
    if entity_type == "appSettings" and str(data.get("settingKey") or "") == PLAN_SETTINGS_KEY:
        raise HTTPException(status_code=405, detail="Use PUT /api/admin/subscription-plans to change plan pricing")
    if entity_type == "customers":
        data = _normalize_customer_phone_storage(
            data, modern_authoritative="phones" in data
        )
    data["id"] = ent_id

    def _as_int(v: Any) -> Optional[int]:
        if v is None:
            return None
        try:
            return int(v)
        except Exception:
            return None

    created_at_in_i = _as_int(created_at_in)

    postgres = str(get_engine().dialect.name or "") == "postgresql"
    customer_guard = (
        _SQLITE_CUSTOMER_PHONE_LOCK
        if entity_type == "customers" and not postgres
        else nullcontext()
    )
    with customer_guard, db_conn() as conn:
        existing = (
            conn.execute(
                text(
                    "SELECT data_json, deleted, created_at, created_by, last_modified FROM entities WHERE type = :type AND id = :id LIMIT 1"
                ),
                {"type": entity_type, "id": ent_id},
            )
            .mappings()
            .first()
        )

        if entity_type == "appSettings" and existing and str((json_loads(existing.get("data_json") or "{}") or {}).get("settingKey") or "") == PLAN_SETTINGS_KEY:
            raise HTTPException(status_code=405, detail="Use PUT /api/admin/subscription-plans to change plan pricing")
        # Fallback to existing metadata when not provided
        created_at = created_at_in_i if created_at_in_i is not None else (int(existing["created_at"]) if existing else None)
        created_by = created_by_in if body.createdBy is not None else (existing.get("created_by") if existing else None)
        # Stamp restore time so delta-sync clients receive the restored row
        # (see docstring). The backup's lastModified is deliberately ignored.
        last_modified = now_ms()

        # For a *new* record, createdAt is required to keep deterministic backups
        if created_at is None:
            raise HTTPException(status_code=400, detail="createdAt is required for new records during restore")

        # Validate createdBy FK if present
        if created_by is not None:
            ok = (
                conn.execute(
                    text("SELECT id FROM users WHERE id = :id LIMIT 1"),  # deleted staff keep their history
                    {"id": str(created_by)},
                )
                .mappings()
                .first()
            )
            if not ok:
                raise HTTPException(status_code=400, detail=f"createdBy user not found: {created_by}")

        # Ensure server truth is consistent with metadata columns
        data["_created"] = int(created_at)
        data["_lastModified"] = int(last_modified)
        data["_deleted"] = bool(deleted)
        if created_by is not None:
            data["createdBy"] = str(created_by)
        else:
            # Remove if present (server will omit createdBy when created_by is NULL)
            data.pop("createdBy", None)

        payload = {
            "type": entity_type,
            "id": ent_id,
            "data_json": json_dumps(data),
            "deleted": bool(deleted),
            "created_at": int(created_at),
            "created_by": str(created_by) if created_by is not None else None,
            "last_modified": int(last_modified),
        }

        if entity_type == "customers" and not deleted:
            # A deterministic restore may contain a genuinely old, phone-less
            # customer. Keep that backup contract grandfathered, while still
            # treating any supplied valid phone as a fresh activation so it
            # cannot collide with an active customer.
            restored_phone_keys = _customer_phone_keys(data)
            _validate_customer_phone_change_conn(
                conn,
                ent_id,
                json_loads(existing.get("data_json") or "{}") if existing else {},
                data,
                postgres=postgres,
                activating=(not existing or bool(existing.get("deleted")))
                and bool(restored_phone_keys),
                phone_fields_touched=bool(CUSTOMER_PHONE_FIELDS & set(data)),
            )

        if existing:
            conn.execute(
                text(
                    """
                    UPDATE entities
                    SET data_json = :data_json,
                        deleted = :deleted,
                        created_at = :created_at,
                        created_by = :created_by,
                        last_modified = :last_modified
                    WHERE type = :type AND id = :id
                    """
                ),
                payload,
            )
        else:
            conn.execute(
                text(
                    """
                    INSERT INTO entities (type, id, data_json, deleted, created_at, created_by, last_modified)
                    VALUES (:type, :id, :data_json, :deleted, :created_at, :created_by, :last_modified)
                    """
                ),
                payload,
            )

    audit(str(admin.get("id")), "restore", entity_type, ent_id, f"Restored {entity_type} {ent_id}", {})
    return EntityResponse(
        id=ent_id,
        type=entity_type,
        deleted=bool(deleted),
        createdAt=int(created_at),
        createdBy=str(created_by) if created_by is not None else None,
        lastModified=int(last_modified),
        data=data,
    )


def _preflight_import_unique_identities(
    prepared: list[
        tuple[
            str,
            set[str],
            list[tuple[str, dict[str, Any], Optional[int], Optional[str]]],
        ]
    ]
) -> None:
    """Reject duplicate identity keys before an import opens a transaction."""
    for name, _seen_ids, active in prepared:
        if name == "customers":
            owners: dict[str, str] = {}
            for record_id, data, _created_at, _created_by in active:
                for key in _customer_phone_keys(data):
                    owner = owners.get(key)
                    if owner and owner != record_id:
                        raise HTTPException(
                            status_code=409,
                            detail=(
                                "Import conflict in 'customers': active records "
                                f"'{owner}' and '{record_id}' share a phone number. "
                                "No data was changed."
                            ),
                        )
                    owners[key] = record_id
        elif name == "receipts":
            owners = {}
            for record_id, data, _created_at, _created_by in active:
                # A receipt may intentionally mirror the same number in two of
                # its own fields. Only a collision with a different receipt is
                # a duplicate identity.
                for key in _receipt_number_keys(data):
                    owner = owners.get(key)
                    if owner and owner != record_id:
                        raise HTTPException(
                            status_code=409,
                            detail=(
                                "Import conflict in 'receipts': active records "
                                f"'{owner}' and '{record_id}' share a receipt number "
                                "across serial/final/temp fields. No data was changed."
                            ),
                        )
                    owners[key] = record_id


@app.post("/api/admin/import")
def admin_bulk_import(
    body: AdminBulkImportRequest,
    request: Request,
    admin: dict[str, Any] = Depends(require_admin),
):
    """
    Transactional whole-backup import (admin only).

    Replaces every listed collection in ONE database transaction:
    - active backup records are upserted exactly (createdAt/createdBy kept)
    - records absent from the backup, or marked _deleted in it, are
      soft-deleted ("prune")
    - every touched row is stamped last_modified = import time so online
      delta-sync clients receive the restored data (not only the deletions)

    A failure anywhere raises and rolls back EVERYTHING — the server can
    never be left half backup / half current data, which the old
    one-request-per-record flow allowed on a mid-import error.
    """
    require_same_origin(request)
    if not ENABLE_ONLINE_IMPORT:
        raise HTTPException(
            status_code=405,
            detail=(
                "Online backup import is disabled. Restore during a maintenance/offline window "
                "with ALBAYAN_ENABLE_ONLINE_IMPORT=true."
            ),
        )

    raw_collections = body.collections or {}
    if not raw_collections:
        raise HTTPException(status_code=400, detail="No collections to import")
    if len(raw_collections) > 20:
        raise HTTPException(status_code=400, detail="Too many collections")

    def _as_int(v: Any) -> Optional[int]:
        if v is None:
            return None
        try:
            return int(v)
        except Exception:
            return None

    now = now_ms()

    # Validate + sanitize everything BEFORE touching the database, so bad
    # input fails fast without opening a transaction at all.
    prepared: list[tuple[str, set[str], list[tuple[str, dict[str, Any], Optional[int], Optional[str]]]]] = []
    for raw_name, raw_records in raw_collections.items():
        name = sanitize_str(str(raw_name))[:40]
        if not name:
            raise HTTPException(status_code=400, detail="Invalid collection name")
        if name == "users":
            raise HTTPException(status_code=400, detail="Users are not imported through this endpoint")
        # Records that only their own validated routes may write (Studio, Social, campaign
        # requests, Meta sync state): a raw import could forge an approved request or prune them all.
        if name in _NON_STORE_COLLECTIONS or name == AD_CAMPAIGN_COLLECTION or re.fullmatch(r"meta[A-Za-z]*State", name):
            raise HTTPException(status_code=405, detail=f"'{name}' cannot be imported through the online API")
        if name in PERSONAL_SCOPED_COLLECTIONS:
            raise HTTPException(
                status_code=405,
                detail="Wallet and subscription history cannot be imported through the online API",
            )
        if name in CLOTHES_INVENTORY_RESTORE_BLOCKED_COLLECTIONS:
            raise HTTPException(
                status_code=405,
                detail="This collection requires a dedicated transactional restore",
            )
        if name in FINANCIAL_MUTATION_COLLECTIONS:
            raise HTTPException(status_code=405, detail="Financial idempotency records cannot be imported")
        records = raw_records or []
        if len(records) > 50000:
            raise HTTPException(status_code=400, detail=f"Too many records in '{name}'")
        seen_ids: set[str] = set()
        active: list[tuple[str, dict[str, Any], Optional[int], Optional[str]]] = []
        for rec in records:
            if not isinstance(rec, dict):
                raise HTTPException(status_code=400, detail=f"'{name}' contains a non-object record")
            validate_relationship_ids(sanitize_json(rec) or {}, f"{name} record")  # validate what will be stored
            try:
                rid = validate_entity_id(rec.get("id"))
            except HTTPException:
                raise HTTPException(status_code=400, detail=f"'{name}' contains an invalid record id")
            if rid in seen_ids:
                raise HTTPException(status_code=400, detail=f"'{name}' contains duplicate id '{rid}'")
            seen_ids.add(rid)
            if rec.get("_deleted"):
                # Stays (or becomes) deleted via the prune step below.
                continue
            data = sanitize_json(rec) or {}
            data["id"] = rid
            if name == "appSettings" and str(data.get("settingKey") or "") == PLAN_SETTINGS_KEY:
                raise HTTPException(status_code=405, detail="The plan catalog is edited only through the subscription-plans route; remove it from the import")
            if name == "dollarPurchases":
                try:  # the FIFO ledger prices every ad: a malformed lot must not enter through a backup
                    data = {**data, **validate_dollar_purchase(data)}
                except HTTPException as purchase_error:
                    raise HTTPException(status_code=400, detail=f"'{name}' record '{rid}': {purchase_error.detail}") from purchase_error
            try:
                protect_company_coverage_fields(name, data)
            except HTTPException as guard_error:
                raise HTTPException(status_code=405, detail=f"'{name}' record '{rid}' carries company-coverage fields, which the online importer cannot restore (restore the encrypted database backup instead)") from guard_error
            # A backup obeys the destroyed-receipt shape too: a Destroyed row
            # carrying money would silently hide it from every reader.
            if name == "receipts":
                _destroyed_import_error = _financial_destroyed_receipt_create_error(data)
                if _destroyed_import_error:
                    raise HTTPException(status_code=400, detail=f"receipts record '{rid}': {_destroyed_import_error}")
            created_at = _as_int(data.get("_created"))
            created_by = sanitize_str(str(data.get("createdBy") or ""))[:80] or None
            active.append((rid, data, created_at, created_by))
        prepared.append((name, seen_ids, active))

    _preflight_import_unique_identities(prepared)

    summary: dict[str, dict[str, int]] = {}
    with (nullcontext() if str(get_engine().dialect.name or "") == "postgresql" else _SQLITE_FINANCIAL_LOCK), db_conn() as conn:
        now = now_ms()  # stamped inside the transaction: every row must sort after writes that landed during validation
        # createdBy FK safety: the entities.created_by column references
        # users.id, so it may only hold ids that actually exist (deleted
        # users included — history stays attributed). Unknown creators get a
        # NULL column while data.createdBy keeps the backup's value.
        user_rows = conn.execute(text("SELECT id FROM users")).mappings().all()
        existing_user_ids = {str(r["id"]) for r in user_rows}

        for (name, _seen_ids, active) in prepared:
            _lean = _inline_media_sql_projection(name, str(conn.engine.dialect.name or ""))  # never load every photo into Python
            existing_rows = conn.execute(
                text(f"SELECT id, deleted, created_at, {_lean[0] if _lean else 'data_json'} AS data_json FROM entities WHERE type = :type ORDER BY id" + (" FOR UPDATE" if str(conn.engine.dialect.name or "") == "postgresql" else "")),
                {"type": name},
            ).mappings().all()
            assert_financial_bulk_import_open(name, existing_rows, active, conn=conn)
            existing_meta = {str(r["id"]): r for r in existing_rows}
            active_ids = {rid for (rid, _d, _c, _cb) in active}
            plan_ids = plan_catalog_ids_kept_out_of_import(name, existing_rows, active_ids)  # never pruned nor overwritten

            pruned = 0
            for eid, meta in existing_meta.items():
                if bool(meta["deleted"]) or eid in plan_ids:
                    continue
                if eid not in active_ids:
                    conn.execute(
                        text("UPDATE entities SET deleted = true, last_modified = :ts WHERE type = :type AND id = :id"),
                        {"ts": now, "type": name, "id": eid},
                    )
                    pruned += 1

            restored = 0
            for (rid, data, created_at_in, created_by_in) in active:
                existing = existing_meta.get(rid)
                created_at = created_at_in if created_at_in is not None else (int(existing["created_at"]) if existing else now)
                col_created_by = created_by_in if (created_by_in and created_by_in in existing_user_ids) else None
                data["_created"] = int(created_at)
                data["_lastModified"] = int(now)
                data["_deleted"] = False
                payload = {
                    "type": name,
                    "id": rid,
                    "data_json": json_dumps(data),
                    "deleted": False,
                    "created_at": int(created_at),
                    "created_by": col_created_by,
                    "last_modified": int(now),
                }
                # A backup whose active set has two records sharing a unique
                # field (e.g. two receipts with the same serialNumber after a
                # swap) trips a partial unique index. Surface a clear 409 instead
                # of an opaque 500; the whole import transaction rolls back.
                try:
                    if existing:
                        conn.execute(
                            text(
                                """
                                UPDATE entities
                                SET data_json = :data_json,
                                    deleted = :deleted,
                                    created_at = :created_at,
                                    created_by = :created_by,
                                    last_modified = :last_modified
                                WHERE type = :type AND id = :id
                                """
                            ),
                            payload,
                        )
                    else:
                        conn.execute(
                            text(
                                """
                                INSERT INTO entities (type, id, data_json, deleted, created_at, created_by, last_modified)
                                VALUES (:type, :id, :data_json, :deleted, :created_at, :created_by, :last_modified)
                                """
                            ),
                            payload,
                        )
                except IntegrityError:
                    raise HTTPException(
                        status_code=409,
                        detail=f"Import conflict in '{name}' (record {rid}): a unique field (e.g. receipt number) collides. The backup was not applied.",
                    )
                restored += 1

            summary[name] = {"restored": restored, "pruned": pruned}

    # Audit AFTER the committed transaction (audit() opens its own connection).
    audit(
        str(admin.get("id")),
        "import",
        "backup",
        "bulk",
        "Transactional server import: " + ", ".join(f"{k}={v['restored']}+{v['pruned']}del" for k, v in summary.items()),
        summary,
    )
    return {"ok": True, "lastModified": now, "collections": summary}


@app.post("/api/batch/delete")
def batch_delete_entities(
    body: BatchDeleteRequest,
    request: Request,
    user: dict[str, Any] = Depends(current_user),
):
    """
    Soft-delete several entities in ONE transaction (all-or-nothing).

    Cascade deletes (a customer with their receipts, ads and linked transfer
    receipts) previously fired one DELETE per record with no retry — on a
    flaky connection some succeeded and some silently failed, leaving the
    cascade half-applied and the failed records resurrecting on other
    devices. This endpoint applies the whole set atomically.

    Permissions mirror the single DELETE endpoint, checked per item BEFORE
    any write. Items already gone from the server are skipped (idempotent),
    matching how a re-run of the same cascade should behave.
    """
    require_same_origin(request)

    normalized: list[tuple[str, str]] = []
    for item in body.items:
        col = sanitize_str(item.collection)[:40]
        eid = sanitize_str(item.id)[:80]
        if not col or not eid:
            raise HTTPException(status_code=400, detail="Invalid collection/id in batch")
        if col in CLOTHES_BUSINESS_COLLECTIONS:
            _require_clothes_subscription(user)
        if col == AD_CAMPAIGN_COLLECTION:
            _require_ad_maker_subscription(user)
            # Campaign workflow status and ownership must be checked under the
            # same row lock as deletion. Use the dedicated single-item route.
            raise HTTPException(
                status_code=405,
                detail="Campaign requests must be deleted individually",
            )
        campaign_existing = None
        if col == "users":
            raise HTTPException(status_code=400, detail="Users cannot be deleted through this endpoint")
        _reject_non_store_collection(col)  # Studio, Social, Meta state: 404 like the single DELETE (this route deleted them)
        if col in PERSONAL_SCOPED_COLLECTIONS:
            raise HTTPException(status_code=405, detail="Wallet and subscription history cannot be deleted")
        if col in CLOTHES_ORDER_SERVER_CONTROLLED_COLLECTIONS:
            raise HTTPException(
                status_code=405,
                detail="Clothes orders must be deleted through the transactional clothes API",
            )
        if col in FINANCIAL_MUTATION_COLLECTIONS:
            raise HTTPException(status_code=405, detail="Financial mutation records are server-controlled")
        if col == "clothesShipments":
            raise HTTPException(
                status_code=405,
                detail="Clothes shipments must be deleted through the transactional clothes API",
            )
        module = _module_for_collection(col)
        delete_action = _action_for_collection(col, "delete")
        if not user_has_permission(user, module, delete_action):
            existing = campaign_existing or get_entity(col, eid)
            if not existing:
                # Missing records are skipped later; nothing to authorize.
                normalized.append((col, eid))
                continue
            creator = existing.get("createdBy") or (existing.get("data") or {}).get("createdBy") or (existing.get("data") or {}).get("creatorId")
            if not user_has_permission(user, module, delete_action, record_creator_id=str(creator or "")):
                raise HTTPException(status_code=403, detail=f"Forbidden: {col}/{eid}")
        if str(user.get("role") or "").lower() == "delivery":
            scoped_existing = campaign_existing or get_entity(col, eid)
            if scoped_existing:
                _enforce_delivery_role_write_scope(user, col, scoped_existing)
        if (
            col == AD_CAMPAIGN_COLLECTION
            and campaign_existing
            and str(user.get("role") or "").lower() != "admin"
            and str((campaign_existing.get("data") or {}).get("status") or "Draft")
            not in AD_CAMPAIGN_DELETABLE_STATUSES
        ):
            raise HTTPException(
                status_code=409,
                detail="Submitted campaigns cannot be deleted while under review",
            )
        if col in {"receipts", "ads", "dollarPurchases"}:
            financial_existing = get_entity(col, eid)
            if financial_existing and not financial_existing.get("deleted"):
                assert_financial_period_open(col, financial_existing.get("data"))
        normalized.append((col, eid))

    deleted = 0
    skipped = 0
    stamps: dict[str, int] = {}
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    financial_batch = any(col in {"receipts", "customers", "ads"} for col, _ in normalized)
    batch_ad_ids = {eid for col, eid in normalized if col == "ads"}
    batch_product_ids = sorted({eid for col, eid in normalized if col == "clothesProducts"})
    guard = (nullcontext() if postgres else _SQLITE_FINANCIAL_LOCK) if financial_batch else nullcontext()
    with guard, (_SQLITE_CLOTHES_LOCK if batch_product_ids and not postgres else nullcontext()):  # sales hold it on SQLite
        with db_conn() as conn:
            # A clothesProduct that an order or shipment still references may
            # not be deleted — the single-item route refuses with 409. The batch
            # route skipped that check (orders pointing at a product that no longer
            # exists cannot be undone from the UI), then ran it before locking the
            # product: a sale committed in between still landed on a deleted one.
            for product_id in batch_product_ids:  # lock, THEN check, like _clothes_delete_product_atomic
                _clothes_lock_row(conn, "clothesProducts", product_id, postgres=postgres)
                if _clothes_product_is_referenced(conn, product_id):
                    raise HTTPException(
                        status_code=409,
                        detail=f"clothesProducts/{product_id} is used by an order or shipment",
                    )
            if financial_batch:
                receipt_ids = {eid for col, eid in normalized if col == "receipts"}
                customer_ids = {eid for col, eid in normalized if col == "customers"}
                if customer_ids:
                    for receipt_row in _financial_active_rows(conn, "receipts"):
                        receipt_data = _financial_row_data(receipt_row)
                        if str(receipt_data.get("customerId") or "") in customer_ids:
                            receipt_ids.add(str(receipt_row["id"]))
                # The ads' receipts are locked too (receipts -> ads -> customers) but are
                # neither reference-checked nor deleted: only receipt_ids are.
                growth_ctx = _unpaid_receipt_growth_ctx()
                all_locked_receipts = _financial_lock_receipts(conn, receipt_ids | _batch_ad_receipt_ids(conn, batch_ad_ids, growth_ctx), postgres=postgres)
                locked_receipts = {receipt_id: all_locked_receipts[receipt_id] for receipt_id in receipt_ids}
                # ONE pass for the whole batch. Per receipt this helper scans
                # BOTH the ads and receipts tables, so a 500-item delete used
                # to run 1,000 unbounded scans inside this locked transaction,
                # each materializing every row's base64 photos.
                reference_index = (
                    build_receipt_reference_index(conn) if locked_receipts else None
                )
                for receipt_id, receipt_row in locked_receipts.items():
                    if not receipt_row or bool(receipt_row["deleted"]):
                        continue
                    reason = _financial_receipt_reference_reason(
                        conn, receipt_id, _financial_row_data(receipt_row),
                        reference_index=reference_index,
                    )
                    if reason:
                        raise HTTPException(
                            status_code=409,
                            detail=f"Receipt {receipt_id} cannot be deleted while linked to {reason}",
                        )
                # Lock order receipts -> ads -> customers, as patch_entity, merge and
                # ad mutate take it: customers first could deadlock an ad move.
                # Locks the batch's ads, refuses a company-funded one, releases their receipt debt.
                _release_batch_ads_for_delete(conn, user, batch_ad_ids, locked_receipts=all_locked_receipts, skip_receipt_ids=receipt_ids, ctx=growth_ctx)
                for customer_id in sorted(customer_ids):
                    _clothes_lock_row(conn, "customers", customer_id, postgres=postgres)
                # SECURITY/INTEGRITY: match the single-delete atomic guard so the
                # batch path cannot orphan a customer's receipts/ads. A customer
                # may only be deleted if every active record that references them
                # is being deleted in this same batch; otherwise refuse (409),
                # exactly like _financial_delete_customer_atomic.
                if customer_ids:
                    # IDs are unique only WITHIN a collection. A pages/R
                    # item (even nonexistent) must not stand in for receipts/R
                    # and permit the customer's actual receipt to be orphaned.
                    batch_records = set(normalized)
                    for linked_collection in ("receipts", "ads"):
                        for linked_row in _financial_active_rows(conn, linked_collection):
                            linked = _financial_row_data(linked_row)
                            if (
                                str(linked.get("customerId") or "") in customer_ids
                                and (linked_collection, str(linked_row["id"])) not in batch_records
                            ):
                                raise HTTPException(
                                    status_code=409,
                                    detail="Customer cannot be deleted while linked records exist",
                                )

            for (col, eid) in normalized:
                exists = (
                    conn.execute(
                        text("SELECT id,data_json,deleted,last_modified FROM entities WHERE type = :type AND id = :id LIMIT 1" + (" FOR UPDATE" if postgres else "")),
                        {"type": col, "id": eid},
                    )
                    .mappings()
                    .first()
                )
                if not exists:
                    skipped += 1
                    continue
                refuse_plan_catalog_delete(col, exists)  # the stored row decides; the 405 rolls the whole batch back
                if not bool(exists["deleted"]):
                    assert_financial_period_open(col, json_loads(exists.get("data_json") or "{}") or {}, conn=conn)
                    if col == "receipts":  # same as the single-item route: company rows on this receipt become direct coverage
                        release_company_rows_for_receipt_delete(conn, eid, ad_rows=_financial_active_rows_for_receipt_bounded(conn, eid), lock_row=_clothes_lock_row,
                                                                row_data=_financial_row_data, write_row=_clothes_write_row, postgres=postgres)
                # Stamped AFTER the lock, above the row's own stamp (like the single DELETE): an
                # edit that committed while this batch waited must not look newer than the delete.
                baseline = int(exists["last_modified"])
                stamp = max(now_ms(), baseline + 1)
                result = conn.execute(
                    text("UPDATE entities SET deleted = true, last_modified = :ts WHERE type = :type AND id = :id AND last_modified = :baseline"),
                    {"ts": stamp, "type": col, "id": eid, "baseline": baseline},
                )
                if result.rowcount != 1:
                    raise HTTPException(status_code=409, detail="Conflict: record has changed")
                stamps[f"{col}:{eid}"] = stamp
                deleted += 1

    for (col, eid) in normalized:
        audit(str(user.get("id")), "delete", col, eid, f"Deleted {col} {eid} (atomic batch)", {})
    return {"ok": True, "deleted": deleted, "skipped": skipped, "stamps": stamps}


@app.delete("/api/collections/{collection}/{entity_id}")
def delete_collection_item(
    collection: str,
    entity_id: str,
    request: Request,
    user: dict[str, Any] = Depends(current_user),
):
    require_same_origin(request)
    _reject_non_store_collection(collection)
    if collection in CLOTHES_BUSINESS_COLLECTIONS:
        _require_clothes_subscription(user)
    if collection == AD_CAMPAIGN_COLLECTION:
        _require_ad_maker_subscription(user)
        deleted_campaign = _soft_delete_ad_campaign_atomic(user, entity_id)
        if not deleted_campaign.get("replayed"):
            audit(
                str(user.get("id")),
                "delete",
                collection,
                entity_id,
                f"Deleted {collection} {entity_id}",
                {},
            )
        return {"ok": True, "lastModified": deleted_campaign["lastModified"]}
    if collection in PERSONAL_SCOPED_COLLECTIONS:
        raise HTTPException(status_code=405, detail="Wallet and subscription history cannot be deleted")
    if collection in CLOTHES_ORDER_SERVER_CONTROLLED_COLLECTIONS:
        raise HTTPException(
            status_code=405,
            detail="Clothes orders must be deleted through the transactional clothes API",
        )
    if collection in FINANCIAL_MUTATION_COLLECTIONS:
        raise HTTPException(status_code=405, detail="Financial mutation records are server-controlled")
    if collection == "clothesShipments":
        raise HTTPException(
            status_code=405,
            detail="Clothes shipments must be deleted through the transactional clothes API",
        )
    if collection == "clothesProducts":
        deleted_product = _clothes_delete_product_atomic(user, entity_id)
        audit(str(user.get("id")), "delete", collection, entity_id, f"Deleted {collection} {entity_id}", {})
        return {"ok": True, "lastModified": deleted_product["lastModified"]}
    module = _module_for_collection(collection)
    delete_action = _action_for_collection(collection, "delete")
    if not user_has_permission(user, module, delete_action):
        existing = get_entity(collection, entity_id)
        if not existing:
            raise HTTPException(status_code=404, detail="Not found")
        creator = existing.get("createdBy") or (existing.get("data") or {}).get("createdBy") or (existing.get("data") or {}).get("creatorId")
        if not user_has_permission(user, module, delete_action, record_creator_id=str(creator or "")):
            raise HTTPException(status_code=403, detail="Forbidden")
    if str(user.get("role") or "").lower() == "delivery":
        scoped_existing = get_entity(collection, entity_id)
        if not scoped_existing:
            raise HTTPException(status_code=404, detail="Not found")
        _enforce_delivery_role_write_scope(user, collection, scoped_existing)

    if collection == AD_CAMPAIGN_COLLECTION and str(user.get("role") or "").lower() != "admin":
        campaign = get_entity(collection, entity_id)
        if not campaign:
            raise HTTPException(status_code=404, detail="Not found")
        if str((campaign.get("data") or {}).get("status") or "Draft") not in AD_CAMPAIGN_DELETABLE_STATUSES:
            raise HTTPException(
                status_code=409,
                detail="Submitted campaigns cannot be deleted while under review",
            )

    if collection in {"receipts", "ads", "dollarPurchases"}:
        financial_existing = get_entity(collection, entity_id)
        if financial_existing and not financial_existing.get("deleted"):
            assert_financial_period_open(collection, financial_existing.get("data"))

    if collection == "customers":
        deleted_customer = _financial_delete_customer_atomic(entity_id)
        audit(str(user.get("id")), "delete", collection, entity_id, f"Deleted {collection} {entity_id}", {})
        return {"ok": True, "lastModified": deleted_customer["lastModified"]}
    if collection == "receipts":
        deleted_receipt = _financial_delete_receipt_atomic(entity_id)
        audit(str(user.get("id")), "delete", collection, entity_id, f"Deleted {collection} {entity_id}",
              {k: (deleted_receipt.get("data") or {}).get(k) for k in ("amountUSD", "amountLocal", "customerId", "status", "serialNumber")})
        return {"ok": True, "lastModified": deleted_receipt["lastModified"]}

    if collection == "ads":  # receipts -> ad locks; releases the ad's grown receipt debt in the same transaction
        deleted_ad = _delete_ad_atomic(user, entity_id, ctx=_unpaid_receipt_growth_ctx(), sqlite_guard=_SQLITE_FINANCIAL_LOCK)
        audit(str(user.get("id")), "delete", collection, entity_id, f"Deleted {collection} {entity_id}", {"releasedReceiptIds": deleted_ad["updatedReceiptIds"]})
        return {"ok": True, "lastModified": deleted_ad["lastModified"]}
    stamp = soft_delete_entity(collection, entity_id, str(user.get("id") or "system"))
    audit(str(user.get("id")), "delete", collection, entity_id, f"Deleted {collection} {entity_id}", {})
    return {"ok": True, "lastModified": stamp}


@app.get("/api/users", response_model=list[UserPublic])
def list_users(user: dict[str, Any] = Depends(current_user)):
    # Admins pass via the role bypass inside user_has_permission; non-admins
    # need the users.view permission (managePermissions implies needing the
    # list too). Previously this was role-gated, which made the users.view
    # permission sold in the Permissions Manager unenforceable.
    if not (
        user_has_permission(user, "users", "view")
        or user_has_permission(user, "users", "managePermissions")
    ):
        raise HTTPException(status_code=403, detail="Forbidden")
    with db_conn() as conn:
        rows = (
            conn.execute(text("SELECT * FROM users WHERE deleted = false ORDER BY email ASC"))
            .mappings()
            .all()
        )
        rows = [dict(r) for r in rows]
    return [user_row_to_public(r) for r in rows]


# The directory permissions (rbac.USER_DIRECTORY_PERMISSIONS) live in the rbac door, because
# Albayan Studio's staff-identity redaction (P1-05) uses the same rule for who counts as staff.
@app.get("/api/users/public")
def list_users_public(user: dict[str, Any] = Depends(current_user)):
    # This endpoint feeds internal assignee/creator dropdowns, but it is also
    # called by narrow customer portals.  Those customers use the existing
    # Employee role, so role alone cannot distinguish them from staff.  Grant
    # the directory only to permissions that operate across users' records;
    # own-only/customer accounts receive a single self row instead.
    can_browse_directory = can_browse_user_directory(user)

    with db_conn() as conn:
        if can_browse_directory:
            query = "SELECT id, name, role FROM users WHERE deleted = false ORDER BY name ASC"
            params: dict[str, Any] = {}
        else:
            query = "SELECT id, name, role FROM users WHERE id = :id AND deleted = false"
            params = {"id": str(user.get("id") or "")}
        rows = conn.execute(text(query), params).mappings().all()
        rows = [dict(r) for r in rows]
    return rows


@app.get("/api/users/tombstones")
def list_user_tombstones(user: dict[str, Any] = Depends(current_user)):
    """id -> name directory of soft-deleted users, for display resolution.

    User deletion is a soft delete (the row is retained forever for audit and
    financial referential integrity), but /api/users and /api/users/public
    filter deleted rows — so every record a deleted user created rendered as
    "Created by: Unknown". Expose ONLY id + name of deleted accounts so
    clients can keep resolving creator names on historical records.

    Privacy semantics: a verified erasure request goes through
    _privacy_anonymize_deleted_user_atomic, which replaces the stored name
    with "Deleted user" — so this endpoint can never resurrect the identity
    of a privacy-anonymized account.
    """
    if not can_browse_user_directory(user):
        return []
    with db_conn() as conn:
        rows = conn.execute(
            text("SELECT id, name FROM users WHERE deleted = true ORDER BY name ASC")
        ).mappings().all()
    return [{"id": str(r["id"]), "name": str(r["name"] or "")} for r in rows]


def _free_email_if_soft_deleted(email: str, now: int) -> bool:
    """Deleted users are only soft-deleted (their row is kept for audit and
    restore), so their email keeps holding the unique constraint FOREVER —
    deleting a user then re-adding them with the same address failed with a
    confusing error. If the address is held by a soft-deleted row, rename that
    tombstone's email (prefix keeps it a valid, unique address) so the live
    address can be reused. Returns True when an address was freed."""
    e = str(email).lower().strip()
    if not e:
        return False
    with db_conn() as conn:
        row = conn.execute(
            text("SELECT id, deleted FROM users WHERE lower(email) = :e LIMIT 1"),
            {"e": e},
        ).mappings().first()
        if not row or not bool(row["deleted"]):
            return False
        conn.execute(
            text("UPDATE users SET email = :new_e, last_modified = :now WHERE id = :id"),
            {"new_e": f"deleted{now}.{e}", "now": now, "id": str(row["id"])},
        )
    return True


def _privacy_anonymized_email(user_id: str) -> str:
    """Stable, non-identifying address for a retained user tombstone."""
    opaque_id = hashlib.sha256(user_id.encode("utf-8")).hexdigest()[:24]
    # Use an application-owned domain: the API's address rule (EmailStr)
    # intentionally rejects reserved ``.invalid`` domains.
    return f"deleted-{opaque_id}@privacy.albayanhub.com"


def _privacy_anonymize_deleted_user_atomic(user_id: str) -> dict[str, Any]:
    """Remove eligible account PII while retaining the user's stable id.

    Financial and business rows refer to ``users.id`` through ``created_by``
    and audit references.  Deleting that row would break their history, so a
    verified deletion request is fulfilled by retaining an inert tombstone and
    replacing personal fields and credentials.  The account must already have
    been soft-deleted through the normal user-management flow.
    """
    user_id = validate_entity_id(user_id)
    replacement_email = _privacy_anonymized_email(user_id)
    replacement_password = hash_password(
        secrets.token_urlsafe(48), iterations=PBKDF2_ITERATIONS_DEFAULT
    )
    now = now_ms()
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    suffix = " FOR UPDATE" if postgres else ""

    with (nullcontext() if postgres else _SQLITE_FINANCIAL_LOCK), _auth_mutation_guard(), db_conn() as conn:
        existing = conn.execute(
            text(f"SELECT * FROM users WHERE id=:id LIMIT 1{suffix}"),
            {"id": user_id},
        ).mappings().first()
        if not existing:
            raise HTTPException(status_code=404, detail="Not found")
        if not bool(existing.get("deleted")):
            raise HTTPException(
                status_code=409,
                detail="Disable this account first, then run privacy anonymization",
            )
        old_name = str(existing.get("name") or "").strip()  # history entries carry only the name

        conn.execute(
            text(
                """
                UPDATE users
                SET name=:name,
                    email=:email,
                    role='Employee',
                    permissions_json=:permissions_json,
                    password_hash=:password_hash,
                    password_salt=:password_salt,
                    password_algo=:password_algo,
                    password_iterations=:password_iterations,
                    deleted=true,
                    last_modified=:last_modified
                WHERE id=:id
                """
            ),
            {
                "id": user_id,
                "name": "Deleted user",
                "email": replacement_email,
                "permissions_json": json_dumps({}),
                "password_hash": replacement_password.hash_hex,
                "password_salt": replacement_password.salt_hex,
                "password_algo": replacement_password.algo,
                "password_iterations": replacement_password.iterations,
                "last_modified": now,
            },
        )

        # Remove authentication artifacts that can contain device/IP details.
        _revoke_user_credentials_conn(conn, user_id)

        # Keep action/resource/user identifiers for accountability and financial
        # referential integrity, but remove free-text and metadata that may
        # contain the person's former name, email address, IP, or user agent.
        # collision_repair rows keep their metadata (ad/page ids, stamps and hashes only): the
        # studio Unlink reads its reversal record back (meta_collisions.reverse_link_removal).
        conn.execute(
            text(
                """
                UPDATE audit_logs
                SET message=:message,
                    metadata_json=CASE WHEN action='collision_repair' THEN metadata_json ELSE :metadata_json END
                WHERE user_id=:id
                   OR (resource_type='users' AND resource_id=:id)
                """
            ),
            {
                "id": user_id,
                "message": "Activity retained after account privacy anonymization",
                "metadata_json": json_dumps({}),
            },
        )

        # Records stamp the creator's display name (createdByName) at creation
        # so ordinary deletion keeps history readable. A verified privacy
        # request must scrub that denormalized copy too: the record ids and the
        # created_by linkage stay for financial integrity, only the human name
        # goes. last_modified is bumped so synced clients replace their cached
        # copies with the scrubbed version. The LIKE branch catches imported
        # legacy rows whose creator lives only inside data_json.
        # Each row is stamped as it is written, with the row locked, above its
        # own stamp (like the batch delete). `now` was read before this
        # transaction waited for its locks and ran the scans above: an edit that
        # committed in between is newer than `now`, and devices only take a newer
        # copy, so a row stamped `now` kept the erased name on every device that
        # had synced the edit (their next save got a 409), and a stamp from
        # before a long wait fell behind the 15 s a delta poll re-scans.
        stamped_rows = conn.execute(
            text(
                "SELECT type, id, data_json, created_by, last_modified FROM entities "
                "WHERE created_by = :id "
                "   OR (created_by IS NULL AND data_json LIKE :pat) ORDER BY type, id" + suffix
            ),
            {"id": user_id, "pat": f"%{user_id}%"},
        ).mappings().all()
        for row in stamped_rows:
            data = json_loads(row.get("data_json") or "{}") or {}
            if not isinstance(data, dict) or not data.get("createdByName"):
                continue
            if row.get("created_by") is None and user_id not in (
                str(data.get("createdBy") or ""),
                str(data.get("creatorId") or ""),
            ):
                continue
            lock_financial_period_for_redaction(str(row["type"]), data, conn=conn)
            data.pop("createdByName", None)
            stamp = max(now_ms(), int(row.get("last_modified") or 0) + 1)
            if "_lastModified" in data:  # the stored copy keeps saying the row's version (as the studio scrub does)
                data["_lastModified"] = stamp
            conn.execute(
                text(
                    "UPDATE entities SET data_json = :data_json, last_modified = :stamp "
                    "WHERE type = :type AND id = :id"
                ),
                {
                    "data_json": json_dumps(data),
                    "stamp": stamp,
                    "type": row["type"],
                    "id": row["id"],
                },
            )
        scrub_actor_name_stamps_conn(conn, user_id, old_name, now, lock_suffix=suffix)  # editedBy / metaImportCompletedByName; stamps each row as it writes it
        scrub_studio_personal_data_conn(conn, user_id)  # P1-16: studio WhatsApp number, reply-log commenter data; never the ledger
        for resource_type, resource_id in studio_audit_resources_conn(conn, user_id):  # R2: an admin's message once quoted a rule name
            conn.execute(text("UPDATE audit_logs SET message=:message WHERE resource_type=:type AND resource_id=:id"),
                         {"message": "Activity retained after account privacy anonymization", "type": resource_type, "id": resource_id})

        updated = conn.execute(
            text("SELECT * FROM users WHERE id=:id LIMIT 1"),
            {"id": user_id},
        ).mappings().first()
        if not updated:
            raise HTTPException(status_code=500, detail="Failed to anonymize account")
        return dict(updated)


def _validated_role(raw_role: Any) -> str:
    role = sanitize_str(str(raw_role or "")).strip()
    if role not in VALID_USER_ROLES:
        raise HTTPException(status_code=400, detail="Invalid user role")
    return role


def _validated_permission_payload(raw_permissions: Any) -> dict[str, list[str]]:
    try:
        return normalize_permissions(raw_permissions)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


# The Delivery Driver template: for a Delivery account every one of these is scoped to its own jobs.
_DRIVER_TEMPLATE_GRANTS = {"deliveries": ("viewOwn", "accept", "complete", "markCollected"), "ads": ("viewOwn",), "customers": ("viewOwn", "viewContacts"), "receipts": ("viewOwn",)}


def _refuse_unheld_target(actor: dict[str, Any], target: dict[str, Any], detail: str, *, driver_template_exempt: bool = False) -> None:
    """Takeover guard: a delegated manager may not act on a colleague who holds a grant the manager lacks.
    A held full action covers its Own variant; a driver's own-scope grants (deliveries.viewOwn/complete)
    are not power an office account could inherit. A password reset (driver_template_exempt) also skips
    the rest of a driver's template grants, but never a driver's other (unscoped) grants. Client twin:
    _targetOutranksEditor."""
    if str(actor.get("role") or "").lower() == "admin":
        return
    driver = str(target.get("role") or "").lower() == "delivery"
    for module, actions in _load_permissions(target.get("permissions_json")).items():
        for action in actions:
            if driver and module == "deliveries" and action in ("viewOwn", "complete"):
                continue
            if driver and driver_template_exempt and action in _DRIVER_TEMPLATE_GRANTS.get(module, ()):
                continue
            base = action[:-3] if action.endswith("Own") else action
            if not user_has_permission(actor, module, action) and not (base != action and user_has_permission(actor, module, base)):
                raise HTTPException(status_code=403, detail=detail)


def _ensure_actor_can_grant_permissions(
    actor: dict[str, Any], permissions: dict[str, list[str]], *, explicit: bool
) -> None:
    """Prevent delegated user managers from granting power they do not have."""
    if str(actor.get("role") or "").lower() == "admin":
        return
    if explicit and permissions and not user_has_permission(actor, "users", "managePermissions"):
        raise HTTPException(status_code=403, detail="users.managePermissions is required to grant permissions")
    for module, actions in permissions.items():
        for action in actions:
            if not user_has_permission(actor, module, action):
                raise HTTPException(
                    status_code=403,
                    detail=f"Cannot grant permission you do not hold: {module}.{action}",
                )


ALLOWED_USER_UPDATE_FIELDS = frozenset(
    {
        "name",
        "email",
        "role",
        "permissions_json",
        "password_hash",
        "password_salt",
        "password_algo",
        "password_iterations",
        "deleted",
        "last_modified",
    }
)


def _refuse_user_delete_conn(conn: Any, user_id: str) -> None:
    """409 while deleting this account would trap work or money: campaigns under review or approved,
    open delivery jobs, charges waiting for confirmation, or wallet money in ANY currency (a deleted
    account can never send, receive or be reversed, so the money could never leave it)."""
    _open_campaigns = conn.execute(
        text(f"SELECT COUNT(*) FROM entities WHERE type='adCampaignRequests' AND deleted=false AND created_by=:uid AND {json_field_sql('status')} IN ('Submitted','Approved')"),
        {"uid": user_id},
    ).scalar() or 0
    if int(_open_campaigns) > 0:  # held or captured money would be trapped in a wallet nobody can use
        raise HTTPException(status_code=409, detail="This account has campaigns under review or approved; decide or stop them first")
    _open_jobs = conn.execute(
        text(f"SELECT COUNT(*) FROM entities WHERE type IN ('receipts','ads') AND deleted=false AND {json_field_sql('deliveryPersonId')}=:uid AND {json_field_sql('deliveryStatus')} IN ('Needs Delivery','In Progress')"),
        {"uid": user_id},
    ).scalar() or 0
    if int(_open_jobs) > 0:  # the delivery board would show these jobs as unassigned
        raise HTTPException(status_code=409, detail="This driver still has open delivery jobs; reassign or finish them first")
    _pending_pay = conn.execute(
        text(f"SELECT COUNT(*) FROM entities WHERE type='walletPaymentRequests' AND deleted=false AND created_by=:uid AND {json_field_sql('status')}='pending'"),
        {"uid": user_id},
    ).scalar() or 0
    if int(_pending_pay) > 0:  # a confirmation after the delete would credit a wallet nobody can use
        raise HTTPException(status_code=409, detail="This account has payment requests waiting for confirmation; cancel them first")
    if any(_wallet_balance_minor(conn, user_id, currency) != 0 for currency in sorted(WALLET_CURRENCIES)):
        raise HTTPException(status_code=409, detail="This account still has money in its wallet; transfer it to another user first, then delete the account")


def _apply_user_update_atomic(
    user_id: str,
    update_fields: dict[str, Any],
    actor: dict[str, Any],
    *,
    expected_role: str | None = None,
    expected_permissions: dict[str, list[str]] | None = None,
) -> None:
    """Apply a user update while atomically preserving one active Admin."""
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _SQLITE_ADMIN_MEMBERSHIP_LOCK
    # A delete re-checks its blockers under the user row lock (PostgreSQL: every money path locks the
    # same row; SQLite: the wallet lock), so a charge, credit or submit racing the delete cannot slip in.
    wallet_guard = _SQLITE_WALLET_LOCK if not postgres and update_fields.get("deleted") is True else nullcontext()
    with guard, _auth_mutation_guard(), wallet_guard:
        with db_conn() as conn:
            if postgres:
                _lock_idempotency_key(
                    conn,
                    "membership",
                    postgres=True,
                    namespace="activeAdmin",
                )
            suffix = " FOR UPDATE" if postgres else ""
            current = conn.execute(
                text(f"SELECT * FROM users WHERE id=:id LIMIT 1{suffix}"),
                {"id": user_id},
            ).mappings().first()
            if not current:
                raise HTTPException(status_code=404, detail="Not found")
            _grants = lambda p: {k: set(v) for k, v in (p or {}).items() if v}  # order and empty modules never matter
            if (expected_role is not None and expected_role.strip().lower() != str(current.get("role") or "").lower()) or (
                expected_permissions is not None and _grants(expected_permissions) != _grants(parse_permissions_json(current.get("permissions_json")))
            ):  # the editor's screen is out of date: never write over another manager's change
                raise HTTPException(status_code=409, detail="Conflict: this user was changed by someone else")
            if (
                str(actor.get("role") or "").lower() != "admin"
                and str(current.get("role") or "").lower() == "admin"
            ):
                raise HTTPException(status_code=403, detail="Only an Admin can modify an Admin account")
            if update_fields.get("deleted") is True and not bool(current.get("deleted")):
                _refuse_user_delete_conn(conn, user_id)

            current_is_admin = (
                str(current.get("role") or "").lower() == "admin"
                and not bool(current.get("deleted"))
            )
            next_role = str(update_fields.get("role", current.get("role")) or "")
            next_deleted = bool(update_fields.get("deleted", current.get("deleted")))
            if str(current.get("role") or "").lower() == "delivery" and next_role.lower() != "delivery" and not next_deleted:
                _open_jobs = conn.execute(  # every editor, the Admin too: the board would show these jobs as unassigned
                    text(f"SELECT COUNT(*) FROM entities WHERE type IN ('receipts','ads') AND deleted=false AND {json_field_sql('deliveryPersonId')}=:uid AND {json_field_sql('deliveryStatus')} IN ('Needs Delivery','In Progress')"),
                    {"uid": user_id},
                ).scalar() or 0
                if int(_open_jobs) > 0:
                    raise HTTPException(status_code=409, detail="This driver still has open delivery jobs; reassign or finish them before changing the role")
            removes_active_admin = current_is_admin and (
                next_role.lower() != "admin" or next_deleted
            )
            if removes_active_admin:
                other_count = conn.execute(
                    text(
                        "SELECT COUNT(*) FROM users "
                        "WHERE lower(role)='admin' AND deleted=false AND id<>:id"
                    ),
                    {"id": user_id},
                ).scalar()
                if int(other_count or 0) < 1:
                    raise HTTPException(
                        status_code=400,
                        detail="Cannot remove the last remaining admin. Promote another user to Admin first.",
                    )

            set_clause = ", ".join(
                f"{key} = :{key}"
                for key in update_fields
                if key in ALLOWED_USER_UPDATE_FIELDS
            )
            params = {**update_fields, "id": user_id}
            conn.execute(text(f"UPDATE users SET {set_clause} WHERE id=:id"), params)
            if "password_hash" in update_fields or update_fields.get("deleted") is True:
                _revoke_user_credentials_conn(conn, user_id)


@app.post("/api/users", response_model=UserPublic)
def create_user(body: CreateUserRequest, request: Request, admin: dict[str, Any] = Depends(current_user)):
    require_same_origin(request)
    # users.add permission (admins pass automatically). Anti-escalation: a
    # non-admin can never create an Admin account.
    if not user_has_permission(admin, "users", "add"):
        raise HTTPException(status_code=403, detail="Forbidden")
    requested_role = _validated_role(body.role)
    requested_permissions = _validated_permission_payload(body.permissions or {})
    _ensure_actor_can_grant_permissions(
        admin, requested_permissions, explicit=body.permissions is not None
    )
    if str(admin.get("role") or "").lower() != "admin":
        if requested_role == "Admin":
            raise HTTPException(status_code=403, detail="Only an Admin can create Admin accounts")
        if requested_role != "Employee" and not user_has_permission(admin, "users", "changeRole"):
            raise HTTPException(status_code=403, detail="users.changeRole is required to create this role")
    email = signin_email_or_400(body.email)  # the stored form must itself be a valid sign-in address
    require_strong_password(body.password, email, body.name)
    now = now_ms()
    pw = hash_password(body.password, iterations=PBKDF2_ITERATIONS_DEFAULT)

    permissions_json = json_dumps(requested_permissions)
    user_id = new_id("user")

    def _insert() -> None:
        with db_conn() as conn:
            conn.execute(
                text(
                    """
                    INSERT INTO users (
                      id, name, email, role, permissions_json,
                      password_hash, password_salt, password_algo, password_iterations,
                      deleted, created_at, created_by, last_modified
                    )
                    VALUES (
                      :id, :name, :email, :role, :permissions_json,
                      :password_hash, :password_salt, :password_algo, :password_iterations,
                      false, :created_at, :created_by, :last_modified
                    )
                    """
                ),
                {
                    "id": user_id,
                    "name": sanitize_str(body.name),
                    "email": email,
                    "role": requested_role,
                    "permissions_json": permissions_json,
                    "password_hash": pw.hash_hex,
                    "password_salt": pw.salt_hex,
                    "password_algo": pw.algo,
                    "password_iterations": pw.iterations,
                    "created_at": now,
                    "created_by": str(admin.get("id")),
                    "last_modified": now,
                },
            )

    try:
        _insert()
    except IntegrityError:
        # Duplicate email. If the holder is a soft-deleted user, free the
        # address and retry so "delete user, then re-add them" just works.
        if not _free_email_if_soft_deleted(str(body.email), now):
            raise HTTPException(status_code=409, detail="A user with this email already exists")
        try:
            _insert()
        except IntegrityError:
            raise HTTPException(status_code=409, detail="A user with this email already exists")

    audit(str(admin.get("id")), "create", "users", user_id, f"Created user {body.email}", user_create_audit_metadata(requested_role, requested_permissions))
    created = _get_user_by_id(user_id)
    if not created:
        raise HTTPException(status_code=500, detail="Failed to create user")
    return user_row_to_public(created)


@app.patch("/api/users/{user_id}", response_model=UserPublic)
def update_user(user_id: str, body: UpdateUserRequest, request: Request, admin: dict[str, Any] = Depends(current_user)):
    require_same_origin(request)
    user_id = sanitize_str(user_id)[:80]
    now = now_ms()
    _actor_is_admin = str(admin.get("role") or "").lower() == "admin"
    _is_self = str(admin.get("id") or "") == user_id
    # Another account is edited only with a users.* write grant: without one, nothing (not even
    # whether the id exists) comes back. The reply carries the target's e-mail and permissions.
    if not _actor_is_admin and not _is_self and not any(
        user_has_permission(admin, "users", perm) for perm in ("edit", "resetPassword", "changeRole", "managePermissions", "delete")
    ):
        raise HTTPException(status_code=403, detail="Forbidden")

    existing = _get_user_by_id(user_id)
    if not existing:
        raise HTTPException(status_code=404, detail="Not found")

    requested_role = _validated_role(body.role) if body.role is not None else None
    requested_permissions = (
        _validated_permission_payload(body.permissions) if body.permissions is not None else None
    )
    if requested_permissions is not None:
        _ensure_actor_can_grant_permissions(admin, requested_permissions, explicit=True)

    # Permission gating. Admins pass everything (role bypass inside
    # user_has_permission); non-admins need the matching users.* permission
    # per field, may self-edit name/email, and can NEVER touch an Admin
    # account, grant the Admin role, or delete themselves.
    if not _actor_is_admin:
        if str(existing.get("role") or "").lower() == "admin":
            raise HTTPException(status_code=403, detail="Only an Admin can modify an Admin account")
        if requested_role == "Admin":
            raise HTTPException(status_code=403, detail="Only an Admin can grant the Admin role")
        _granted: list[str] = []

        def _need(perm: str) -> None:
            if not user_has_permission(admin, "users", perm):
                raise HTTPException(status_code=403, detail="Forbidden")
            _granted.append(perm)

        if (body.name is not None or body.email is not None) and not _is_self:
            _need("edit")
        if body.email is not None and not _is_self and signin_email_or_400(body.email) != str(existing.get("email") or "").lower():
            # A new sign-in address locks its owner out (and would hand over the account the day
            # reset e-mails exist): the same takeover guard as a password reset.
            _refuse_unheld_target(admin, existing, "Cannot change the sign-in email of a user who holds permissions you do not", driver_template_exempt=True)
        if body.password is not None:
            if _is_self:
                # Self password changes must verify the current password.
                raise HTTPException(status_code=400, detail="Use /api/auth/password-change to change your own password")
            _need("resetPassword")
            # Setting someone's password IS taking over their account: never for a
            # colleague who holds power the manager lacks (legacy names ignored).
            # A driver's template grants are scoped to their own jobs; any other grant counts.
            _refuse_unheld_target(admin, existing, "Cannot reset the password of a user who holds permissions you do not", driver_template_exempt=True)
        if requested_role is not None and requested_role != str(existing.get("role") or ""):
            if _is_self:
                raise HTTPException(status_code=403, detail="You cannot change your own role")
            _need("changeRole")
            # The role-flip chain (-> Delivery, reset the password, -> back) must not beat the guard above.
            _refuse_unheld_target(admin, existing, "Cannot change the role of a user who holds permissions you do not")
            # A driver with open jobs keeps the Delivery role: checked for every editor under the row lock.
        if body.permissions is not None:
            _need("managePermissions")
        if body.deleted is not None:
            if body.deleted is True and _is_self:
                raise HTTPException(status_code=400, detail="You cannot delete your own account")
            _need("delete")
        if not _is_self and not _granted:  # {} or the same role changes nothing: no reply with another account's details
            raise HTTPException(status_code=403, detail="Forbidden")

    # SECURITY: Whitelist allowed fields to prevent SQL injection
    update_fields: dict[str, Any] = {}

    if body.name is not None:
        update_fields["name"] = sanitize_str(body.name)
    if body.email is not None:
        update_fields["email"] = signin_email_or_400(body.email)  # 400 before anything is written (was a 500 after the commit)
    if requested_role is not None:
        update_fields["role"] = requested_role
    if requested_permissions is not None:
        update_fields["permissions_json"] = json_dumps(requested_permissions)
    if body.password is not None:
        require_strong_password(body.password, body.email or existing.get("email"), body.name or existing.get("name"))
        pw = hash_password(body.password, iterations=PBKDF2_ITERATIONS_DEFAULT)
        update_fields["password_hash"] = pw.hash_hex
        update_fields["password_salt"] = pw.salt_hex
        update_fields["password_algo"] = pw.algo
        update_fields["password_iterations"] = pw.iterations
    if body.deleted is not None:
        if body.deleted is True:
            with db_conn() as conn:  # first here (the release below must never touch a live request), again under the row lock
                _refuse_user_delete_conn(conn, user_id)
            with (nullcontext() if str(get_engine().dialect.name or "") == "postgresql" else _SQLITE_WALLET_LOCK), db_conn() as conn:  # a crashed approval's capture must not die with the account
                _parked = conn.execute(
                    text(f"SELECT id, data_json FROM entities WHERE type='adCampaignRequests' AND created_by=:uid AND {json_field_sql('status')} NOT IN ('Approved','Stopped')"),
                    {"uid": user_id},
                ).mappings().all()
                for _row in _parked:  # the returned money then shows in the wallet, and the locked re-check refuses the delete
                    _tx = release_open_campaign_capture(conn, _WALLET_PAYMENTS_CTX, {**(json_loads(_row["data_json"] or "{}") or {}), "id": str(_row["id"])}, str(admin.get("id") or ""))
                    if _tx:  # audited (kept forever) like every release door, on this transaction
                        audit(str(admin.get("id") or ""), "wallet_release", AD_CAMPAIGN_COLLECTION, str(_row["id"]), f"Returned an orphan capture for {_row['id']}", {"transactionId": _tx, "source": "account_delete"}, conn=conn)
        update_fields["deleted"] = bool(body.deleted)

    if not update_fields:  # a no-op body writes nothing and audits nothing
        return user_row_to_public(existing)
    update_fields["last_modified"] = now

    # SECURITY: Validate all keys are in whitelist before building SQL
    invalid_fields = [k for k in update_fields.keys() if k not in ALLOWED_USER_UPDATE_FIELDS]
    if invalid_fields:
        raise HTTPException(status_code=400, detail=f"Invalid field(s): {', '.join(invalid_fields)}")

    # LOCKOUT GUARD: never let the LAST active admin lose admin (by being
    # soft-deleted or demoted). Without this, an admin could self-demote (or
    # delete the only other admin then self-demote) and leave the platform with
    # zero admins — every admin-only endpoint (users, import, restore, audit)
    # then 403s and recovery needs direct DB access.
    def _apply_update() -> None:
        _apply_user_update_atomic(user_id, update_fields, admin, expected_role=body.expectedRole, expected_permissions=body.expectedPermissions)

    try:
        _apply_update()
    except IntegrityError:
        # Changing email to one already used by another user. If that other
        # user is soft-deleted, free the address and retry (same rule as
        # create_user) so old deleted accounts never hold emails hostage.
        if body.email is None or not _free_email_if_soft_deleted(str(body.email), now):
            raise HTTPException(status_code=409, detail="A user with this email already exists")
        try:
            _apply_update()
        except IntegrityError:
            raise HTTPException(status_code=409, detail="A user with this email already exists")

    _action, _message, _meta = user_update_audit(existing, update_fields)  # which fields, role/permission diff, reset, delete (never a password)
    audit(str(admin.get("id")), _action, "users", user_id, _message, _meta)
    # Use include-deleted fetch so "delete user" can return a response instead of 404
    # (the regular _get_user_by_id() filters deleted=false).
    updated = _get_user_by_id_any(user_id)
    if not updated:
        raise HTTPException(status_code=404, detail="Not found")
    return user_row_to_public(updated)


@app.post("/api/users/{user_id}/privacy-anonymize", response_model=UserPublic)
def privacy_anonymize_user(
    user_id: str,
    request: Request,
    body: dict[str, Any] = Body(...),
    admin: dict[str, Any] = Depends(current_user),
):
    """Fulfil a verified account-deletion request without breaking records.

    This is intentionally separate from ordinary soft deletion.  Only an
    Admin may use it, the target must already be disabled, and the caller must
    type an account-specific confirmation phrase.
    """
    require_same_origin(request)
    user_id = validate_entity_id(user_id)
    if str(admin.get("role") or "").lower() != "admin":
        raise HTTPException(status_code=403, detail="Admin only")
    if str(admin.get("id") or "") == user_id:
        raise HTTPException(status_code=400, detail="You cannot anonymize your own account")

    expected_confirmation = f"ANONYMIZE {user_id}"
    supplied_confirmation = str((body or {}).get("confirmation") or "").strip()
    if not constant_time_equal(supplied_confirmation, expected_confirmation):  # bytes: a non-ASCII paste was a TypeError (500)
        raise HTTPException(
            status_code=400,
            detail=f'Type "{expected_confirmation}" to confirm privacy anonymization',
        )

    updated = _privacy_anonymize_deleted_user_atomic(user_id)
    audit(
        str(admin.get("id")),
        "privacy_anonymize",
        "users",
        user_id,
        "Anonymized a deleted user after a verified privacy request",
        {},
    )
    return user_row_to_public(updated)

_COMPANY_DEBT_COVERAGE_CTX = {
    "audit": audit,
    "validate_entity_id": validate_entity_id,
    "sanitize_str": sanitize_str,
    "financial_request_hash": _financial_request_hash,
    "sqlite_financial_lock": lambda: _SQLITE_FINANCIAL_LOCK,
    "lock_idempotency_key": _lock_idempotency_key,
    "financial_check_marker": _financial_check_marker,
    "financial_get_marker": _financial_get_marker,
    "financial_entity_result": _financial_entity_result,
    "clothes_lock_row": _clothes_lock_row,
    "financial_row_data": _financial_row_data,
    "financial_due_total": _financial_due_total,
    "financial_active_rows_for_receipt_bounded": _financial_active_rows_for_receipt_bounded,
    "clothes_write_row": _clothes_write_row,
    "iso_utc": _iso_utc,
    "insert_entity_in_transaction": _insert_entity_in_transaction,
    # Resolve at request time so test/fault-injection monkeypatches keep working.
    "financial_insert_marker": lambda *args, **kwargs: _financial_insert_marker(*args, **kwargs),
    "project_entity_media_for_user": _project_entity_media_for_user,
}
app.include_router(
    create_company_debt_coverage_router(
        require_admin_dependency=require_admin,
        require_same_origin=require_same_origin,
        ctx=_COMPANY_DEBT_COVERAGE_CTX,
    )
)
app.include_router(create_legacy_lyd_debt_router(  # POST /api/ads/{id}/legacy-lyd-debt (server/legacy_lyd_debt.py, u1#3)
    current_user_dependency=current_user, require_same_origin=require_same_origin, ctx={**_COMPANY_DEBT_COVERAGE_CTX,
    "financial_receipt_ids": _financial_receipt_ids, "financial_lock_receipts": _financial_lock_receipts,
    "financial_active_rows": _financial_active_rows, "ad_funding_markers": AD_FUNDING_MUTATION_COLLECTION,
    "validate_ad_plan": lambda *a, **k: _financial_validate_ad_plan(*a, **k), "apply_stop": lambda *a, **k: _financial_apply_stop(*a, **k),
    "reclassify_paid": lambda *a, **k: _financial_reclassify_ad_for_paid_receipt(*a, **k)}))


_WALLET_PAYMENTS_CTX = {
    "validate_receipt_image": lambda photo: _validate_ad_campaign_image_source(photo)[0],
    "media_validation_slot": lambda *a, **k: _ad_campaign_media_validation_slot(*a, **k),  # every full decode (receipts, Social Studio posts)
    "wallet_balance_minor": _wallet_balance_minor,
    "validate_wallet_values": _validate_wallet_values,
    "find_entity_by_idempotency": _find_entity_by_idempotency,
    "lock_idempotency_key": _lock_idempotency_key,
    "insert_entity_in_transaction": _insert_entity_in_transaction,
    "entity_from_db_row": _entity_from_db_row,
    "iso_utc": _iso_utc,
    "audit": audit,
    "sqlite_wallet_lock": lambda: _SQLITE_WALLET_LOCK,
    "is_postgres": lambda: str(get_engine().dialect.name or "") == "postgresql",
    # Campaign-actions extras (submit / review / stop / publish-status router):
    "sqlite_patch_lock": lambda: _SQLITE_ENTITY_PATCH_LOCK,
    "require_ad_maker_subscription": _require_ad_maker_subscription,
    "user_has_permission": user_has_permission,
    "enforce_ad_campaign_rate": _enforce_ad_campaign_mutation_rate,
    "project_entity_media_for_user": _project_entity_media_for_user,
    "get_entity": get_entity, "patch_entity": patch_entity,
    "validate_entity_id": validate_entity_id, "sanitize_str": sanitize_str,
    # Subscription-plans extras:
    "wallet_available_after_holds": _wallet_available_after_holds,
    "lock_and_validate_wallet_users": _lock_and_validate_wallet_users,
    "parse_subscription_expiry": _parse_subscription_expiry,
    "service_subscription_catalog": lambda: SERVICE_SUBSCRIPTION_CATALOG,
}
app.include_router(
    create_subscription_plans_router(
        current_user_dependency=current_user,
        require_same_origin=require_same_origin,
        ctx=_WALLET_PAYMENTS_CTX,
    )
)
app.include_router(
    create_wallet_payments_router(
        current_user_dependency=current_user,
        require_same_origin=require_same_origin,
        ctx=_WALLET_PAYMENTS_CTX,
    )
)
app.include_router(
    create_ad_campaign_actions_router(  # submit/review/stop/publish-status (server/systems/ads_studio/ad_campaign_actions.py)
        current_user_dependency=current_user,
        require_same_origin=require_same_origin,
        # Late-bound (P1-01, P1-10): submit/review moved out of this file still call main's helpers as they are at call time.
        ctx={**_WALLET_PAYMENTS_CTX,
             "get_entity": lambda *a, **k: get_entity(*a, **k), "patch_entity": lambda *a, **k: patch_entity(*a, **k),
             "audit": lambda *a, **k: audit(*a, **k), "iso_utc": lambda *a, **k: _iso_utc(*a, **k),
             "sanitize_str": lambda *a, **k: sanitize_str(*a, **k), "user_has_permission": lambda *a, **k: user_has_permission(*a, **k),
             "require_ad_maker_subscription": lambda *a, **k: _require_ad_maker_subscription(*a, **k),
             "enforce_ad_campaign_rate": lambda *a, **k: _enforce_ad_campaign_mutation_rate(*a, **k),
             "project_entity_media_for_user": lambda *a, **k: _project_entity_media_for_user(*a, **k),
             "prepare_ad_campaign_fields": lambda *a, **k: _prepare_ad_campaign_fields(*a, **k),
             "media_validation_slot": lambda *a, **k: _ad_campaign_media_validation_slot(*a, **k),
             "wallet_available_after_holds": lambda *a, **k: _wallet_available_after_holds(*a, **k),
             "business_today": lambda *a, **k: _business_today(*a, **k)},
    )
)

# Register the focused read-only Meta Ads integration before the SPA catch-all.
app.include_router(
    create_ad_media_router(
        current_user_dependency=current_user,
        get_entity_fn=get_entity,
        user_has_permission_fn=user_has_permission,
        max_data_url_length=MAX_DATA_URL_LENGTH,
    )
)
app.include_router(
    create_page_media_router(
        current_user_dependency=current_user,
        get_entity_fn=get_entity,
        user_has_permission_fn=user_has_permission,
        max_data_url_length=MAX_DATA_URL_LENGTH,
    )
)
app.include_router(
    create_clothes_media_router(
        current_user_dependency=current_user,
        get_entity_fn=get_entity,
        user_has_permission_fn=user_has_permission,
        require_clothes_subscription_fn=_require_clothes_subscription,
        max_data_url_length=MAX_DATA_URL_LENGTH,
    )
)
app.include_router(
    create_meta_ads_router(
        current_user_dependency=current_user,
        require_same_origin=require_same_origin,
    )
)
_SOCIAL_STUDIO_CTX = {
    **_WALLET_PAYMENTS_CTX,
    "validate_image": lambda photo: _validate_ad_campaign_image_source(photo)[0],
    "list_entities": list_entities, "upsert_entity": upsert_entity,
    "soft_delete_entity": soft_delete_entity, "sanitize_json": sanitize_json,
    "new_id": new_id, "is_admin": lambda user: str(user.get("role") or "").lower() == "admin",
    "has_ad_maker_subscription": _has_active_ad_maker_subscription,
}
app.include_router(
    create_social_studio_router(
        current_user_dependency=current_user,
        require_same_origin=require_same_origin,
        ctx=_SOCIAL_STUDIO_CTX,
    )
)
app.include_router(
    create_operations_router(
        current_user_dependency=current_user,
        require_same_origin=require_same_origin,
        audit_fn=audit,
    )
)
app.include_router(
    create_full_backup_router(
        current_user_dependency=current_user,
        audit_fn=audit,
        release_sha=RELEASE_SHA,
    )
)
app.add_middleware(AbortCutBackupDownload)  # the last one added = outside every @app.middleware("http") layer
app.include_router(create_audit_router(  # /api/audit, /cleanup, /stats (server/audit_routes.py)
    current_user_dependency=current_user, require_same_origin=require_same_origin,
    ctx={"user_has_permission": lambda *a, **k: user_has_permission(*a, **k),
         "audit": lambda *a, **k: audit(*a, **k), "audit_keep_actions": _AUDIT_KEEP_ACTIONS}))
app.include_router(create_studio_router(  # /api/studio: Albayan Studio v2 (server/systems/ads_studio/studio_api.py)
    current_user_dependency=current_user, require_same_origin=require_same_origin,
    ctx={"user_has_permission": lambda *a, **k: user_has_permission(*a, **k), "audit": lambda *a, **k: audit(*a, **k),
         "validate_entity_id": lambda *a, **k: validate_entity_id(*a, **k)}))
from .meta_collisions import create_meta_collisions_router  # P0-10: Studio campaigns in Manager's books
app.include_router(create_meta_collisions_router(current_user_dependency=current_user))  # GET /api/meta-ads/collisions (admin)
app.include_router(
    create_delivery_ops_router(
        current_user_dependency=current_user,
        require_same_origin=require_same_origin,
        ctx={"user_has_permission": user_has_permission},
    )
)
app.include_router(create_office_alerts_router(  # /api/office-alerts: what needs a person (server/office_alerts.py)
    current_user_dependency=current_user, require_same_origin=require_same_origin,
    ctx={"user_has_permission": lambda *a, **k: user_has_permission(*a, **k), "audit": lambda *a, **k: audit(*a, **k)}))
# Must be registered before the SPA catch-all, or index.html would answer the
# verification requests and both platforms would reject the association.
app.include_router(create_app_links_router())


# ==========================================
# SPA CATCH-ALL ROUTE (Must be LAST)
# ==========================================
# Serve index.html for all frontend routes (SPA routing)
# This allows URLs like /ads, /receipts, /customers to work
# Must stay in sync with VIEW_TO_PATH in src/11-routing-cloud.js — every view
# needs a real URL that survives a refresh / a shared link.
FRONTEND_ROUTES = {
    "/control-center",
    "/analytics",
    "/ads",
    "/customers",
    "/receipts",
    "/pages",
    "/users",
    "/deliveries",
    "/reconciliation",
    "/settings",
    "/audit-logs",
    "/delivery",
    "/receipt-balance",
    "/no-access",
    "/smart-systems",
    "/clothes-system",
    "/ads-studio",
    "/studio",
    "/studio/",
    "/service",
    "/wallet",
    "/plans",
    "/charge-wallet",
    "/more",
    "/collect",
    "/reminders", "/today", "/alerts", "/statement",
    "/account",
}

@app.get("/{path:path}")
def spa_catch_all(path: str, request: Request):
    """
    Catch-all route for SPA frontend routing.
    Returns index.html for known frontend routes, 404 for unknown paths.
    """
    full_path = f"/{path}"

    # A trailing slash changes how the browser resolves the shell's relative
    # asset URLs ("/studio/script.js" does not exist), leaving the page on
    # "Loading…" forever. Send it to the slash-less route instead.
    if len(full_path) > 1 and full_path.endswith("/") and full_path.rstrip("/") in FRONTEND_ROUTES:
        query = f"?{request.url.query}" if request.url.query else ""
        return RedirectResponse(url=f"{full_path.rstrip('/')}{query}", status_code=308)

    # Serve index.html for known frontend routes
    if full_path in FRONTEND_ROUTES:
        return _serve_versioned_index()
    
    # Return 404 for unknown paths (not a frontend route and not an API route)
    raise HTTPException(status_code=404, detail="Not found")
