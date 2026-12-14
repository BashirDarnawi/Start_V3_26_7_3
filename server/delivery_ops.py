"""Delivery operations that are not plain CRUD.

Split out of main.py to keep it under its architecture line cap. The only
endpoint here answers "which deliveries are stuck?" for the dispatch screen;
its finder (find_stuck_deliveries) is shared with the office alerts job.

PERMISSION NOTE: deliveries.assign is deliberately grantable on its own, so
this endpoint must not become a side door to receipts money. Customer ids and
amounts are included ONLY for callers who also hold receipts.view, and a
driver account sees only its own rows.
"""

from datetime import datetime
from typing import Any, Callable

from fastapi import APIRouter, Body, Depends, HTTPException, Request
from sqlalchemy import text

from .db import db_conn, get_engine, json_loads, now_ms
from .entity_projection import _inline_media_sql_projection


STUCK_SCAN_LIMIT = 5000


def find_stuck_deliveries(conn: Any, cutoff_ts: int) -> list[dict[str, Any]]:
    """Receipts whose delivery is 'In Progress' and was accepted (or, without a readable
    acceptedDate, created) before ``cutoff_ts`` (milliseconds).

    The one finder behind POST /api/deliveries/check-stuck and the office alerts job
    (server/office_alerts.py). Each item: ``id``, ``data`` (the receipt WITHOUT its inline photos),
    ``acceptedDate`` (as stored), ``acceptedTs`` and ``createdAt`` (milliseconds).

    Production receipts carry inline base64 photos (up to 8MB each), so loading EVERY receipt's
    data_json to filter in Python could materialize gigabytes and OOM-kill the small ECS task. The
    database keeps only the candidate rows (on Postgres through the deliveryStatus index) and
    strips the photos before a row leaves it. Capped as a backstop.
    """
    dialect = str(get_engine().dialect.name or "")
    projection = _inline_media_sql_projection("receipts", dialect)
    lean = projection[0] if projection else "data_json"
    if dialect == "postgresql":
        candidates = "(data_json::jsonb ->> 'deliveryStatus') = 'In Progress'"
    else:
        # SQLite (dev): a text match narrows the scan; the exact check is the Python one below.
        candidates = "data_json LIKE '%In Progress%'"
    rows = (
        conn.execute(
            text(
                f"SELECT id, {lean} AS data_json, created_at, last_modified "
                "FROM entities "
                "WHERE type = 'receipts' AND deleted = false "
                f"AND {candidates} "
                f"LIMIT {STUCK_SCAN_LIMIT}"
            )
        )
        .mappings()
        .all()
    )
    found: list[dict[str, Any]] = []
    for row in rows:
        data = json_loads(row.get("data_json") or "{}") or {}
        if not isinstance(data, dict):
            continue
        if str(data.get("deliveryStatus") or "").strip() != "In Progress":
            continue
        # Check when it was accepted or last modified
        created_ts = int(row.get("created_at") or 0)
        accepted_date = data.get("acceptedDate")
        if accepted_date:
            try:
                accepted_dt = datetime.fromisoformat(accepted_date.replace('Z', '+00:00'))
                accepted_ts = int(accepted_dt.timestamp() * 1000)
            except Exception:
                accepted_ts = created_ts
        else:
            accepted_ts = created_ts
        if accepted_ts < cutoff_ts:
            found.append({
                "id": row.get("id"),
                "data": data,
                "acceptedDate": accepted_date,
                "acceptedTs": accepted_ts,
                "createdAt": created_ts,
            })
    return found


def create_delivery_ops_router(
    *,
    current_user_dependency: Callable[..., Any],
    require_same_origin: Callable[[Request], None],
    ctx: dict[str, Any],
) -> APIRouter:
    router = APIRouter(prefix="/api/deliveries", tags=["deliveries"])

    @router.post("/check-stuck")
    def check_stuck_deliveries(
        request: Request,
        hours_threshold: int = 72,
        payload: dict[str, Any] | None = Body(default=None),
        user: dict[str, Any] = Depends(current_user_dependency),
    ):
        """
        Find deliveries that have been 'In Progress' for more than X hours (default: 72h = 3 days).
        Requires the deliveries.assign permission (admins pass automatically) —
        matching the client-side gate. Returns stuck delivery receipts for review.
        """
        require_same_origin(request)
        if not ctx["user_has_permission"](user, "deliveries", "assign"):
            raise HTTPException(status_code=403, detail="Forbidden")
        caller_uid = str(user.get("id") or "")
        is_delivery_role = str(user.get("role") or "").lower() == "delivery"
        # deliveries.assign is grantable on its own, so it must not become a side
        # door to receipt money and customer ids.
        can_see_receipt_money = ctx["user_has_permission"](user, "receipts", "view")

        # The client sends hours_threshold in the JSON body; also accept the query
        # param for backwards compatibility (body wins).
        if isinstance(payload, dict) and payload.get("hours_threshold") is not None:
            try:
                hours_threshold = int(payload.get("hours_threshold"))
            except (TypeError, ValueError, OverflowError):  # 1e400 / Infinity parse to float("inf")
                hours_threshold = 72

        hours_threshold = max(1, min(int(hours_threshold), 720))  # Min 1 hour, max 30 days
        cutoff_ts = now_ms() - (hours_threshold * 60 * 60 * 1000)
    
        stuck_deliveries = []
        with db_conn() as conn:
            found = find_stuck_deliveries(conn, cutoff_ts)
        for item in found:
            data = item["data"]
            # A driver only ever sees their OWN stuck deliveries.
            if is_delivery_role and str(data.get("deliveryPersonId") or "") != caller_uid:
                continue
            row_out = {
                "id": item["id"],
                "tempReceiptNo": data.get("tempReceiptNo"),
                "finalReceiptNo": data.get("finalReceiptNo"),
                "deliveryPersonId": data.get("deliveryPersonId"),
                "acceptedDate": item["acceptedDate"],
                "hoursStuck": int((now_ms() - item["acceptedTs"]) / (1000 * 60 * 60)),
            }
            # Money and the customer link are receipts data. A dispatcher
            # granted only deliveries.assign gets the operational list —
            # which is what this screen needs — without the amounts.
            if can_see_receipt_money:
                row_out["customerId"] = data.get("customerId")
                row_out["amountLocal"] = data.get("amountLocal")
                row_out["amountUSD"] = data.get("amountUSD")
            stuck_deliveries.append(row_out)

        return {
            "ok": True,
            "stuck_count": len(stuck_deliveries),
            "hours_threshold": hours_threshold,
            "stuck_deliveries": stuck_deliveries
        }

    return router
