"""Old LYD-only ad debts: the guards and the route that prices or releases them (u1#3).

Before the allocation arrays an unpaid ad could record its debt on a receipt ONLY as
dinars in ``dueAmountToUseLYD``. When no trusted rate prices that figure
(``_financial_unpriced_lyd_debt``), every reader counts it as $0 and nothing may guess
its dollars (docs/DATA_COMPATIBILITY.md), yet it is the debt's only record.

* ``refuse_unpriced_lyd_debt`` is the 409 the funding re-planners (stop, relink and
  settle-relink, an ordinary edit that keeps the ad Not Paid, unsettle) raise while such
  a figure exists, instead of zeroing or detaching it. ``refuse_lyd_rate_patch`` keeps a
  generic PATCH from pricing it silently; patch_entity calls it on the LOCKED row.
  ``settle_lyd_figure_after_edit`` checks the row an ordinary edit is about to save: a
  Paid or Won't Pay edit settles or writes the debt off with the rest of the ad (the
  figure is cleared, kept in the history and an audit row), and no edit brings an LYD
  figure no reader counts back to life, priced at a rate the derive just copied from a
  receipt or as a live debt again (a round trip through Won't Pay or Paid did both).
  ``record_receipt_cancel_trail`` keeps the same record when a receipt cancel clears it.
* POST /api/ads/{id}/legacy-lyd-debt quotes, then commits, ONE audited conversion at a
  rate a person types: a USD due row on the debt's receipt (a paid row when that receipt
  is already Paid; a due row in a stored stop baseline, with the live rows re-planned at
  the stored spend), capped at the ad's unfunded spend. Company coverage of that receipt
  that no ad holds (receipt coverage could not see this debt) pays its share first, as a
  company row with its own ledger line, as it did for an ad priced all along. It
  releases the figure instead
  when nothing of it can be owed (its receipt is closed, or paid rows plus company money
  already cover a positive spend), or when an Admin, or someone who may edit both ads and
  receipts, records why it cannot be booked (``cannot_book``). A shape whose receipt or
  amount is unknown is never priced ("review": only ``cannot_book`` applies). The figure
  stays in the ad's edit history and in the audit row. ``exchangeRate`` and
  ``amountLocal`` are never written: the typed rate prices the debt, not the ad, and a
  dollar row cannot be re-priced by a later rate edit.

Main-owned helpers arrive through ``ctx`` (registered in main.py), so the route stays
one API contract with the rest of the money code, like company_debt_coverage.py.
"""

from __future__ import annotations

from contextlib import nullcontext
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from typing import Any, Callable

from fastapi import APIRouter, Depends, HTTPException, Request

from .company_debt_coverage import (
    company_pool_total_minor,
    company_row_receipt_ids,
    plan_company_debt_coverage,
    record_coverage_assignment,
    unassigned_coverage_minor,
)
from .db import db_conn, get_engine, json_dumps, json_loads
from .entity_projection import can_read_related_receipt
from .financial_core import (
    MAX_EXCHANGE_RATE,
    OLD_LYD_DEBT_FIELD,
    OLD_LYD_DEBT_REASON_FIELD,
    _financial_ad_committed,
    _financial_ad_effective_amount,
    _financial_ad_payment_status,
    _financial_allocation_map,
    _financial_due_total,
    _financial_legacy_due_receipt_id,
    _financial_lyd_figure_live,
    _financial_minor,
    _financial_note_lyd_figure_cleared,
    _financial_outgoing,
    _financial_receipt_transferable,
    _financial_rows_from_allocation_map,
    _financial_trusted_rate,
    _financial_unpriced_lyd_debt,
    _financial_unpriced_lyd_due,
    _financial_usd,
)
from .operations import assert_financial_period_open
from .rbac import is_within_delivery_scope, user_has_permission
from .schemas import AdLegacyLydDebtQuote, AdLegacyLydDebtRequest, AdLegacyLydDebtResponse, EntityResponse

# The exact refusals. The client translates them by prefix (_SERVER_REFUSAL_AR and
# describe409), so a text may only ever grow at its end.
UNPRICED_LYD_DEBT_REFUSAL = "This ad's old LYD debt has no usable exchange rate; the office must set its rate on the ad first"
NO_UNPRICED_LYD_DEBT = "This ad has no old LYD debt without a rate"
UNDO_REFUND_FIRST = "Undo this ad's refund before setting its old debt rate"
QUOTE_CHANGED = "The old debt amount changed; review it again"
BELOW_ONE_CENT = "At this rate the old debt is less than one cent; check the rate"
BAD_RATE = "Enter the old debt's exchange rate: above 0.001, at most 1000, and not 1"
CAPPED_NOT_ACKNOWLEDGED = (
    "At this rate the old debt is more than this ad still owes, so the rate may be wrong; "
    "confirm the capped amount to save it"
)
CANNOT_BOOK_FORBIDDEN = "Only an Admin, or someone who can edit both ads and receipts, can release an old debt without recording it"
CANNOT_BOOK_REASON_REQUIRED = "Enter why this old debt cannot be recorded"
NEEDS_REVIEW = (
    "This ad's old LYD debt needs review: its receipt or amount is unknown, "
    "so it can only be released without recording"
)
SAVE_FIELDS_REQUIRED = "idempotencyKey and expectedRecordMinorUSD are required to save"
OWES_ANOTHER_RECEIPT = "A receipt funding an ad that owes another receipt must remain paid"  # main.py's text

IDEMPOTENCY_NAMESPACE = "adLegacyLydDebt"
HISTORY_FIELD = OLD_LYD_DEBT_FIELD  # "Old LYD Debt": every record of the figure, here and in financial_core
HISTORY_REASON_FIELD = OLD_LYD_DEBT_REASON_FIELD
_CLOSED_RECEIPT_STATUSES = frozenset({"Canceled", "Lost", "Destroyed"})
_TERMINAL_AD_STATUSES = frozenset({"Stopped", "Canceled", "Completed", "Lost"})
_RATE_MISMATCH = Decimal("0.2")  # the typed rate is >20% from the receipt's trusted rate


def _ad_label(ad: dict[str, Any], ad_id: str = "") -> str:
    """The ad's own title (or Meta name), else its id: what an unsettle refusal names."""
    for key in ("title", "metaAdName"):
        value = ad.get(key)
        label = " ".join(value.split())[:120] if isinstance(value, str) else ""
        if label:
            return label
    return str(ad_id or ad.get("id") or "")


def _receipt_closed(data: dict[str, Any]) -> bool:
    return (
        str(data.get("status") or "") in _CLOSED_RECEIPT_STATUSES
        or str(data.get("deliveryStatus") or "") == "Canceled"
    )


def _row_closed(row: Any) -> bool:
    """A missing, deleted, canceled, lost or destroyed receipt (or a canceled delivery).
    Unreadable stored data is treated as open, the refusal that changes nothing."""
    if not row or bool(row["deleted"]):
        return True
    try:
        data = json_loads(row.get("data_json") or "{}")
    except Exception:
        return False
    return isinstance(data, dict) and _receipt_closed(data)


def _refund_stash_minor(ad: dict[str, Any]) -> int:
    """refundDueLegacyLYD in cents inside an active refund; junk or stale copies are 0."""
    if str(ad.get("refundType") or "None") not in {"Full", "Partial"}:
        return 0
    try:
        return _financial_minor(ad.get("refundDueLegacyLYD"), "stored refund legacy due")
    except HTTPException:
        return 0


def refuse_unpriced_lyd_debt(
    ad: dict[str, Any],
    *,
    unsettle_receipt_id: str | None = None,
    receipt_row: Callable[[str], Any] | None = None,
    ad_id: str = "",
) -> None:
    """409 while the ad holds an LYD-only debt no trusted rate prices.

    Stop, relink and an ordinary edit get the plain refusal. An unsettle of receipt P
    names the blocking ad after the existing English prefix: when the debt's receipt is
    another, still open receipt, the debt must stay where it is ("owes another
    receipt"); when it is P itself or a closed receipt, the office prices or releases it
    first.
    """
    debt_receipt_id = _financial_unpriced_lyd_debt(ad)
    if not debt_receipt_id:
        return
    if unsettle_receipt_id is None:
        raise HTTPException(status_code=409, detail=UNPRICED_LYD_DEBT_REFUSAL)
    label = _ad_label(ad, ad_id)
    if (
        debt_receipt_id != unsettle_receipt_id
        and receipt_row is not None
        and not _row_closed(receipt_row(debt_receipt_id))
    ):
        raise HTTPException(status_code=409, detail=f"{OWES_ANOTHER_RECEIPT}: {label}")
    raise HTTPException(status_code=409, detail=f"{UNPRICED_LYD_DEBT_REFUSAL}: {label}")


def refuse_unpriced_lyd_edit(existing: dict[str, Any] | None, requested: dict[str, Any] | None, *, derived: bool = False) -> None:
    """S3: an ordinary edit that leaves the ad Not Paid refuses while it holds the debt.

    A Paid or Won't Pay edit settles or writes off the whole debt and may go on
    (settle_lyd_figure_after_edit then clears the figure and keeps its record).
    The payment status is read as _financial_derive_ad reads it: that derive drops
    a requested ``isPaid``, so {paymentStatus: "", isPaid: true} (and isPaid alone
    on an isPaid-only legacy row) must not read Paid here and then save Not Paid,
    detaching an In-Shop figure or pricing a Driver one at its receipt's rate.
    ``derived`` checks the row the derive built, as a backstop to the request read.
    """
    if not isinstance(existing, dict) or not _financial_unpriced_lyd_debt(existing):
        return
    if derived:
        status = _financial_ad_payment_status(requested)
    else:
        request = requested if isinstance(requested, dict) else {}
        status = _financial_ad_payment_status({**existing, **{k: v for k, v in request.items() if k != "isPaid"}})
    if status == "not_paid":
        raise HTTPException(status_code=409, detail=UNPRICED_LYD_DEBT_REFUSAL)


def refuse_lyd_rate_patch(existing: dict[str, Any], updates: dict[str, Any]) -> None:
    """A generic PATCH may not put a trusted rate beside an unpriced LYD mirror.

    It would price the figure with no capacity check, no re-plan and no record. Run on
    the locked row: a refund undo landing between the route's read and the write would
    otherwise slip past. Paid ads that still link a mirror count too (the due reader
    ignores payment status), and so does an active refund's stash, which an undo would
    bring back priced at the new rate. Untrusted values (1, 0.001, junk) price nothing
    and stay allowed, as does any rate on an ad with no such figure.
    """
    if not isinstance(existing, dict) or not isinstance(updates, dict) or "exchangeRate" not in updates:
        return
    if _financial_trusted_rate(updates.get("exchangeRate")) is None:
        return
    try:
        unpriced = _financial_unpriced_lyd_due(existing)
    except (HTTPException, TypeError, ValueError, ArithmeticError):
        unpriced = False
    if unpriced or (_refund_stash_minor(existing) > 0 and _financial_legacy_due_receipt_id(existing)):
        raise HTTPException(status_code=409, detail=UNPRICED_LYD_DEBT_REFUSAL)


def _requested_rate(value: Any) -> Decimal | None:
    """The typed rate rounded half-up to 4 decimals; refused (never clamped) when untrusted."""
    if value is None:
        return None
    try:
        rate = Decimal(str(value))
    except (InvalidOperation, ValueError):
        raise HTTPException(status_code=400, detail=BAD_RATE) from None
    if not rate.is_finite() or rate <= 0 or rate > Decimal(str(MAX_EXCHANGE_RATE)) + 1:
        raise HTTPException(status_code=400, detail=BAD_RATE)
    rate = rate.quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP)
    if _financial_trusted_rate(rate) is None:  # blank, exactly 1, <= 0.001 or > 1000
        raise HTTPException(status_code=400, detail=BAD_RATE)
    return rate


def _money_text(minor: int) -> str:
    return f"{Decimal(int(minor)) / Decimal(100):.2f}"


def _receipt_label(receipt: dict[str, Any] | None, receipt_id: str) -> str:
    if isinstance(receipt, dict):
        for key in ("serialNumber", "finalReceiptNo", "tempReceiptNo"):
            value = str(receipt.get(key) or "").strip()
            if value:
                return value[:80]
    return receipt_id


def _with_history(plan: dict[str, Any], changes: list[dict[str, str]], actor_name: str, now_iso: str) -> dict[str, Any]:
    history = list(plan.get("editHistory")) if isinstance(plan.get("editHistory"), list) else []
    history.append({"editedAt": now_iso, "editedBy": actor_name or "System", "changes": changes})
    plan["editHistory"] = history
    plan["editCount"] = len(history)
    plan["lastUpdated"] = now_iso
    return plan


def settle_lyd_figure_after_edit(
    existing: dict[str, Any] | None,
    saved: dict[str, Any],
    *,
    actor: dict[str, Any],
    ad_id: str,
    audit: Callable[..., Any] | None = None,
) -> None:
    """The backstop on the row an ordinary edit is about to save, after _financial_derive_ad (u1#3).

    The derive never writes dueAmountToUseLYD, so the stored figure rides along into
    whatever the edit makes of the ad, and a Driver derive copies its receipt's rate:
    * a live unpriced debt on the stored row kept Not Paid: 409 (refuse_unpriced_lyd_edit);
    * the same debt marked Paid or Won't Pay: the edit settles or writes off the whole
      debt, so the figure goes with it (kept, it came back priced at the receipt's rate
      on the trip back to Not Paid, with no capacity check and no record);
    * any other figure no reader counts (_financial_lyd_figure_live: left on a Paid or
      Won't Pay ad by an older edit, detached from its receipt, shadowed by due rows)
      that the saved row would count, or hold as a live unpriced debt again: it goes
      too. The stored row read it as $0 and the old-debt route finds nothing to price
      there, so a refusal would leave no way out.
    Every other figure is left exactly as it was (a priced one stays priced, as before).
    Gone means dueAmountToUseLYD 0 in ``saved``, the figure in the ad's edit history,
    and an audit row through ``audit`` (main.py passes it the edit's own connection).
    The audit row's receiptId is the receipt the STORED row named; for not_carried_back
    the receipt this edit links the ad to goes under targetReceiptId, apart: that
    receipt never carried the figure, and naming it as the debt's would tell whoever
    reconciles it that its customer's debt was written down.
    """
    if not isinstance(existing, dict) or not isinstance(saved, dict):
        return
    refuse_unpriced_lyd_edit(existing, saved, derived=True)
    debt_receipt_id = _financial_unpriced_lyd_debt(existing)
    target_receipt_id = None
    if debt_receipt_id:  # the derived row is Paid or Won't Pay (refused above otherwise)
        reason = "marked_paid" if _financial_ad_payment_status(saved) == "paid" else "marked_wont_pay"
        receipt_id = debt_receipt_id
    elif not _financial_lyd_figure_live(existing) and _financial_lyd_figure_live(saved):
        reason, target_receipt_id = "not_carried_back", _financial_legacy_due_receipt_id(saved)
        receipt_id = (  # what the stored row named, or none (an orphaned figure)
            _financial_legacy_due_receipt_id(existing)
            or str(existing.get("receiptId") or "")
            or str(existing.get("linkedDeliveryReceiptId") or "")
        )
    else:
        return
    # The predicate (stored row) or the live check (saved row) has read this amount as valid.
    lyd = _financial_minor((existing if debt_receipt_id else saved).get("dueAmountToUseLYD"), "stored due allocation")
    saved["dueAmountToUseLYD"] = 0.0
    actor_name = " ".join(str(actor.get("name") or "").split())[:120] if isinstance(actor, dict) else ""
    now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    _with_history(saved, [{"field": HISTORY_FIELD, "from": f"{_money_text(lyd)} LYD", "to": "0.00 LYD"}], actor_name, now_iso)
    if audit is not None:
        metadata = {"action": "release", "trigger": "edit", "releaseReason": reason, "lydMinor": lyd,
                    "lyd": _financial_usd(lyd), "receiptId": receipt_id, "exchangeRate": None, "pricedUSD": None,
                    "recordedUSD": 0.0, "paymentStatus": _financial_ad_payment_status(saved)}
        if target_receipt_id is not None:
            metadata["targetReceiptId"] = target_receipt_id
        audit(
            str(actor.get("id") or "") if isinstance(actor, dict) else "", "legacyLydDebt", "ads", ad_id,
            "Released an old LYD ad debt", metadata,
        )


def record_receipt_cancel_trail(
    before: dict[str, Any],
    after: dict[str, Any],
    *,
    receipt_id: str,
    actor: dict[str, Any] | None,
    ad_id: str,
    audit: Callable[..., Any] | None = None,
) -> None:
    """S6's record: a receipt cancel that cleared the figure (or a refund's stash of it) keeps it (u1#3).

    The ad's edit history gets the "Old LYD Debt" change and its cause
    (_financial_note_lyd_figure_cleared, by the person who closed the receipt), and
    ``audit`` (main.py passes it the cancel's own connection, so a refused cancel keeps
    neither) the "Released an old LYD ad debt" row the route's receipt_closed release
    writes. Nothing cleared, nothing written.
    """
    actor_name = " ".join(str(actor.get("name") or "").split())[:120] if isinstance(actor, dict) else ""
    lyd = _financial_note_lyd_figure_cleared(before, after, "receipt_closed", actor_name=actor_name)
    if lyd and audit is not None:
        audit(
            str(actor.get("id") or "") if isinstance(actor, dict) else "", "legacyLydDebt", "ads", ad_id,
            "Released an old LYD ad debt",
            {"action": "release", "trigger": "receiptCancel", "releaseReason": "receipt_closed", "lydMinor": lyd,
             "lyd": _financial_usd(lyd), "receiptId": receipt_id, "exchangeRate": None, "pricedUSD": None,
             "recordedUSD": 0.0},
        )


def plan_legacy_lyd_debt(
    ad: dict[str, Any],
    receipt: dict[str, Any] | None,
    *,
    rate: Decimal | None,
    cannot_book: bool,
    reason: str,
    actor_id: str,
    actor_name: str,
    now_iso: str,
    reclassify_paid: Callable[..., dict[str, Any] | None],
    apply_stop: Callable[[dict[str, Any], int], dict[str, Any]],
    unassigned_company_minor: int = 0,
) -> tuple[dict[str, Any] | None, dict[str, Any]]:
    """Pure: ``(ad to write, quote)``. The ad is None for a review, or while a price lacks its rate.

    ``receipt`` is the debt receipt's stored data (None when missing or deleted). Order:
    an explicit cannot_book release; review when the receipt is unknown (receiptId names
    one of the ad's own paid rows: an old stamp, never the debt's receipt); release when
    the receipt is closed; review when the amount the debt is measured against is $0,
    missing or contradicted by a Paid baseline; release when paid rows plus company money
    cover it; price otherwise. The price is round_half_up(lyd / rate), the formula of
    _financial_legacy_lyd_due_minor, and is capped at the unfunded amount.

    ``unassigned_company_minor`` is the receipt's company coverage no ad holds: receipt
    coverage could not see this debt, so its share stayed there. The record takes it
    first, as a company row (what that coverage gave the priced twin of this ad); the
    receipt's customer cash pays only the rest, so a covered receipt settled with
    little cash still prices the debt and the next stop still fits that cash.
    """
    debt_receipt_id = _financial_unpriced_lyd_debt(ad)
    if not debt_receipt_id:
        raise HTTPException(status_code=409, detail=NO_UNPRICED_LYD_DEBT)
    lyd = _financial_minor(ad.get("dueAmountToUseLYD"), "stored due allocation")
    closed = receipt is None or _receipt_closed(receipt)
    paid = not closed and _financial_receipt_transferable(receipt)
    company = company_pool_total_minor(ad)
    collection_method = str(ad.get("collectionMethod") or "")
    paid_raw = ad.get("receiptAllocations")
    if collection_method == "driver" and not (isinstance(paid_raw, list) and paid_raw):
        paid_raw = ad.get("mergedPaidAllocations")  # older Driver rows kept their paid rows only here
    paid_rows = _financial_allocation_map(paid_raw)
    baseline = ad.get("stopAllocationBaseline") if isinstance(ad.get("stopAllocationBaseline"), dict) else None
    if baseline is not None:
        # Measured against the ad's ORIGINAL funding, as the stop that froze it was.
        baseline_paid = _financial_allocation_map(baseline.get("receipt"))
        legacy_elsewhere = (
            0
            if str(baseline.get("dueLegacyReceiptId") or debt_receipt_id) == debt_receipt_id
            else _financial_minor(baseline.get("dueLegacy"), "stop baseline legacy due")
        )
        target = _financial_minor(ad.get("amountUSD"), "ad amount")
        funded = (
            sum(baseline_paid.values())
            + sum(_financial_allocation_map(baseline.get("due")).values())
            + legacy_elsewhere
            + company
        )
        stamp = paid_rows.get(debt_receipt_id, 0) > 0 or baseline_paid.get(debt_receipt_id, 0) > 0
        settled_baseline = bool(baseline.get("paymentStatus")) and _financial_ad_payment_status(
            {"paymentStatus": baseline.get("paymentStatus")}
        ) == "paid"
    else:
        target = _financial_ad_effective_amount(ad)
        funded = sum(paid_rows.values()) + company
        stamp = paid_rows.get(debt_receipt_id, 0) > 0
        settled_baseline = False
    unfunded = target - funded
    receipt_rate = _financial_trusted_rate(receipt.get("exchangeRate")) if receipt is not None else None
    quote: dict[str, Any] = {
        "action": "price",
        "releaseReason": None,
        "reviewReason": None,
        "receiptId": debt_receipt_id,
        "receiptLabel": _receipt_label(receipt, debt_receipt_id),
        "receiptVisible": True,
        "receiptPaid": paid if receipt is not None else None,
        "receiptRate": float(receipt_rate) if receipt_rate is not None else None,
        "lydMinor": lyd,
        "exchangeRate": None,
        "pricedMinorUSD": None,
        "recordMinorUSD": 0,
        "companyMinorUSD": 0,
        "recordedAs": None,
        "capped": False,
        "rateMismatch": False,
        "budgetWillChange": False,
        "budgetAfterEditMinorUSD": None,
        "cannotBookAllowed": False,
    }
    release_reason = review_reason = None
    if cannot_book:
        release_reason = "cannot_book"
    elif stamp:
        review_reason = "receipt_unknown"
    elif closed:
        release_reason = "receipt_closed"
    elif target <= 0 or settled_baseline:
        review_reason = "amount_unknown"
    elif unfunded <= 0:
        release_reason = "already_funded"

    plan = dict(ad)
    plan["dueAmountToUseLYD"] = 0.0
    lyd_text = f"{_money_text(lyd)} LYD"
    if release_reason:
        quote.update(action="release", releaseReason=release_reason)
        if collection_method == "in_shop" and str(ad.get("receiptId") or "") == debt_receipt_id:
            plan["receiptId"] = ""  # as a receipt cancel does; a Driver link stays
        changes = [{"field": HISTORY_FIELD, "from": lyd_text, "to": "0.00 LYD"}]
        if release_reason == "cannot_book":
            changes.append({"field": HISTORY_REASON_FIELD, "from": "—", "to": reason})
        return _with_history(plan, changes, actor_name, now_iso), quote
    if review_reason:
        quote.update(action="review", reviewReason=review_reason)
        return None, quote

    recorded_as = "stopBaseline" if baseline is not None else "paid" if paid else "due"
    quote["recordedAs"] = recorded_as
    if rate is None:
        return None, quote
    priced = int((Decimal(lyd) / rate).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    if priced <= 0:
        raise HTTPException(status_code=409, detail=BELOW_ONE_CENT)
    record = min(priced, unfunded)
    quote.update(exchangeRate=float(rate), pricedMinorUSD=priced, recordMinorUSD=record, capped=priced > unfunded)
    quote["rateMismatch"] = receipt_rate is not None and abs(rate - receipt_rate) > receipt_rate * _RATE_MISMATCH
    if baseline is not None:
        due = _financial_allocation_map(baseline.get("due"))
        due[debt_receipt_id] = due.get(debt_receipt_id, 0) + record
        plan["stopAllocationBaseline"] = {**baseline, "due": _financial_rows_from_allocation_map(due)}
        # Re-plan the live rows from the new baseline at the stored spend, in this same
        # write: capacity is checked now, coverage readers see the live due share, and a
        # relink before the next stop keeps the receipt link.
        replanned = apply_stop(plan, _financial_ad_effective_amount(ad))
        if company_pool_total_minor(replanned) != company:
            raise HTTPException(status_code=409, detail="Conflict: ad funding has changed")
        replanned["status"] = str(ad.get("status") or replanned.get("status") or "")
        if "stoppedAt" in ad:  # the re-plan is no new stop: keep the stop's own time, or none
            replanned["stoppedAt"] = ad["stoppedAt"]
        else:
            replanned.pop("stoppedAt", None)
        plan = replanned
    else:
        plan["dueAllocations"] = [{"receiptId": debt_receipt_id, "amountUSD": _financial_usd(record)}]
        plan["dueAmountToUseUSD"] = _financial_usd(record)
        plan["receiptAllocations"] = _financial_rows_from_allocation_map(paid_rows)
        if collection_method == "driver":
            plan["mergedPaidAllocations"] = [dict(row) for row in plan["receiptAllocations"]]
            plan["hasMergedPaidFunds"] = bool(plan["receiptAllocations"])
        if (
            recorded_as == "due"
            and collection_method == "in_shop"
            and str(ad.get("status") or "") not in _TERMINAL_AD_STATUSES
            and sum(paid_rows.values()) + record + company < _financial_minor(ad.get("amountUSD"), "ad amount")
        ):
            # The next ordinary edit re-derives an In-Shop budget from its funding.
            quote.update(budgetWillChange=True, budgetAfterEditMinorUSD=sum(paid_rows.values()) + record + company)
    live_due = _financial_allocation_map(plan.get("dueAllocations")).get(debt_receipt_id, 0)
    if unassigned_company_minor > 0 and live_due > 0:
        # The coverage's own planner, on this ad alone: due -> company row, baselines in step.
        landed = plan_company_debt_coverage(
            debt_receipt_id, min(int(unassigned_company_minor), live_due), [(str(ad.get("id") or ""), plan)]
        ).ads
        if landed:
            plan, quote["companyMinorUSD"] = dict(landed[0].data), int(landed[0].moved_minor)
    if paid:
        # What the settle cascade would have written for a priced mirror: the due row (or
        # the baseline's) becomes paid funding, Paid only when fully funded. implied_cap=0
        # keeps the rowless-gap conversion off.
        plan = reclassify_paid(plan, debt_receipt_id, actor_id=actor_id, implied_cap=0) or plan
    to_text = f"{lyd_text} ÷ {rate:.4f} = {_money_text(priced)} USD"
    if record != priced:
        to_text += f"; {_money_text(record)} USD recorded"
    if quote["companyMinorUSD"]:
        to_text += f"; {_money_text(quote['companyMinorUSD'])} USD covered by the company"
    return _with_history(plan, [{"field": HISTORY_FIELD, "from": lyd_text, "to": to_text}], actor_name, now_iso), quote


def _refuse_overcommitted_receipt(
    receipt: dict[str, Any] | None, receipt_id: str, planned_rows: list[Any], row_data: Callable[[Any], dict[str, Any]]
) -> None:
    """The debt receipt's ONE pot after the plan: every ad's paid, due and company rows on
    it (this ad as planned) plus transfers out stay within _financial_due_total.

    A company row landed from unassigned coverage asks the per-pool validators for
    nothing, so when it pays the whole record no check counted it at all: a receipt
    whose room another ad had since taken took the debt anyway.
    """
    if not isinstance(receipt, dict):
        return
    committed = _financial_outgoing(receipt)
    for row in planned_rows:
        data = row_data(row)
        if str(data.get("recordType") or "") != "receipt":
            committed += _financial_ad_committed(data, receipt_id)
    if committed > _financial_due_total(receipt):
        raise HTTPException(status_code=409, detail=f"Insufficient balance on receipt {receipt_id}")


def _may_cannot_book(user: dict[str, Any]) -> bool:
    return user_has_permission(user, "ads", "edit") and user_has_permission(user, "receipts", "edit")


def _receipt_visible(row: Any, user: dict[str, Any]) -> bool:
    """Receipt details (number, rate, paid state) only for those who may read the receipt."""
    if not row:
        return True  # no row: the quote holds the bare id the ad already shows, nothing more
    try:
        data = json_loads(row.get("data_json") or "{}") or {}
    except Exception:
        data = {}
    entity = {"type": "receipts", "deleted": False, "data": data if isinstance(data, dict) else {},
              "createdBy": row.get("created_by")}
    return can_read_related_receipt(entity, user, user_has_permission)


def _visible_quote(quote: dict[str, Any], visible: bool) -> dict[str, Any]:
    """A7: without access to the receipt, no number, rate or paid state, not even through
    recordedAs ("due", an unpaid receipt, and "paid" both read "receipt") or the budget
    warning, which the planner gives only for an unpaid receipt: both budget fields are null."""
    if visible:
        return dict(quote)
    recorded_as = "receipt" if quote.get("recordedAs") in {"due", "paid"} else quote.get("recordedAs")
    return {**quote, "receiptLabel": "", "receiptVisible": False, "receiptPaid": None,
            "receiptRate": None, "rateMismatch": False, "recordedAs": recorded_as,
            "budgetWillChange": None, "budgetAfterEditMinorUSD": None}


def create_legacy_lyd_debt_router(
    current_user_dependency: Callable[..., dict[str, Any]],
    require_same_origin: Callable[[Request], Any],
    ctx: dict[str, Any],
) -> APIRouter:
    router = APIRouter()

    def replay(conn: Any, prior: dict[str, Any], user: dict[str, Any], include_media: bool) -> AdLegacyLydDebtResponse:
        # A response-loss retry is a new read of the CURRENT row: an old marker never
        # restores access after the actor loses the grant (as the stop and mutate replays).
        replayed = ctx["financial_entity_result"](conn, "ads", str(prior.get("adId") or ""))
        if replayed.get("deleted"):
            raise HTTPException(status_code=404, detail="Ad not found")
        data = replayed.get("data") or {}
        if not is_within_delivery_scope(user, data):
            raise HTTPException(status_code=403, detail="Forbidden")
        creator = str(replayed.get("createdBy") or data.get("createdBy") or data.get("creatorId") or "")
        if not (
            user_has_permission(user, "ads", "view", record_creator_id=creator)
            or user_has_permission(user, "ads", "edit", record_creator_id=creator)
        ):
            raise HTTPException(status_code=403, detail="Forbidden")
        receipt_id = str(prior.get("receiptId") or "")
        row = ctx["clothes_lock_row"](conn, "receipts", receipt_id, postgres=False) if receipt_id else None
        quote = {**(prior.get("quote") or {}), "cannotBookAllowed": _may_cannot_book(user)}
        return AdLegacyLydDebtResponse(
            committed=True,
            quote=AdLegacyLydDebtQuote(**_visible_quote(quote, _receipt_visible(row, user))),
            ad=EntityResponse(**ctx["project_entity_media_for_user"](replayed, user, include_media)),
            replayed=True,
        )

    @router.post("/api/ads/{ad_id}/legacy-lyd-debt", response_model=AdLegacyLydDebtResponse)
    def price_or_release_old_lyd_ad_debt(
        ad_id: str,
        body: AdLegacyLydDebtRequest,
        request: Request,
        include_media: bool = True,
        user: dict[str, Any] = Depends(current_user_dependency),
    ):
        """Quote, or commit, the one conversion or release of an old LYD-only ad debt."""
        require_same_origin(request)
        ad_id = ctx["validate_entity_id"](ad_id)
        actor_id = ctx["validate_entity_id"](user.get("id"))
        commit = body.mode == "commit"
        rate = _requested_rate(body.exchangeRate)
        cannot_book = body.releaseReason == "cannot_book"
        reason = ctx["sanitize_str"](str(body.reason or ""), 500)
        idem = ctx["sanitize_str"](str(body.idempotencyKey or ""), 120)
        if cannot_book and not _may_cannot_book(user):
            raise HTTPException(status_code=403, detail=CANNOT_BOOK_FORBIDDEN)
        if commit and (not idem or body.expectedRecordMinorUSD is None):
            raise HTTPException(status_code=400, detail=SAVE_FIELDS_REQUIRED)
        if commit and cannot_book and not reason:
            raise HTTPException(status_code=400, detail=CANNOT_BOOK_REASON_REQUIRED)
        expected_company = int(body.expectedCompanyMinorUSD or 0)  # the company share the confirm showed
        request_hash = ctx["financial_request_hash"]({
            "adId": ad_id,
            "mode": body.mode,
            "exchangeRate": f"{rate:.4f}" if rate is not None else None,
            "expectedLastModified": int(body.expectedLastModified),
            "expectedRecordMinorUSD": body.expectedRecordMinorUSD,
            "expectedCompanyMinorUSD": expected_company,
            "releaseReason": body.releaseReason,
            "reason": reason,
            "acknowledgeCapped": bool(body.acknowledgeCapped),
        }) if commit else ""
        postgres = str(get_engine().dialect.name or "") == "postgresql"
        guard = nullcontext() if postgres else ctx["sqlite_financial_lock"]()
        with guard, db_conn() as conn:
            if commit:
                ctx["lock_idempotency_key"](conn, idem, postgres=postgres, namespace=IDEMPOTENCY_NAMESPACE)
                prior = ctx["financial_check_marker"](
                    ctx["financial_get_marker"](conn, ctx["ad_funding_markers"], IDEMPOTENCY_NAMESPACE, idem),
                    actor_id,
                    request_hash,
                )
                if prior:
                    return replay(conn, prior, user, include_media)

            initial = ctx["clothes_lock_row"](conn, "ads", ad_id, postgres=False)
            if not initial or bool(initial["deleted"]):
                raise HTTPException(status_code=404, detail="Ad not found")
            initial_data = ctx["financial_row_data"](initial)
            creator = str(initial.get("created_by") or initial_data.get("createdBy") or initial_data.get("creatorId") or "")
            if not user_has_permission(user, "ads", "edit", record_creator_id=creator):
                raise HTTPException(status_code=403, detail="Forbidden")
            # Money mutations lock receipts (sorted) -> the ad, like the stop and mutate paths.
            locked = ctx["financial_lock_receipts"](
                conn, ctx["financial_receipt_ids"](initial_data) | company_row_receipt_ids(initial_data), postgres=postgres
            )
            ad_row = ctx["clothes_lock_row"](conn, "ads", ad_id, postgres=postgres)
            if not ad_row or bool(ad_row["deleted"]):
                raise HTTPException(status_code=404, detail="Ad not found")
            if int(ad_row["last_modified"]) != int(body.expectedLastModified):
                raise HTTPException(status_code=409, detail="Conflict: ad has changed")
            ad = ctx["financial_row_data"](ad_row)
            if not is_within_delivery_scope(user, ad):
                raise HTTPException(status_code=403, detail="Forbidden")
            if (ctx["financial_receipt_ids"](ad) | company_row_receipt_ids(ad)) - set(locked):
                raise HTTPException(status_code=409, detail="Conflict: ad funding has changed")

            debt_receipt_id = _financial_unpriced_lyd_debt(ad)
            if str(ad.get("refundType") or "None") in {"Full", "Partial"} and (
                debt_receipt_id or _refund_stash_minor(ad) > 0
            ):
                raise HTTPException(status_code=409, detail=UNDO_REFUND_FIRST)
            if not debt_receipt_id:
                raise HTTPException(status_code=409, detail=NO_UNPRICED_LYD_DEBT)
            assert_financial_period_open("ads", ad, conn=conn)

            receipt_row = locked.get(debt_receipt_id)
            receipt = (
                ctx["financial_row_data"](receipt_row)
                if receipt_row and not bool(receipt_row["deleted"])
                else None
            )
            ad_rows = ctx["financial_active_rows"](conn, "ads")
            plan, quote = plan_legacy_lyd_debt(
                ad,
                receipt,
                rate=rate,
                cannot_book=cannot_book,
                reason=reason,
                actor_id=actor_id,
                actor_name=ctx["sanitize_str"](str(user.get("name") or ""), 120),
                now_iso=ctx["iso_utc"](),
                reclassify_paid=ctx["reclassify_paid"],
                apply_stop=ctx["apply_stop"],
                unassigned_company_minor=unassigned_coverage_minor(
                    receipt, debt_receipt_id, ad_rows, ctx["financial_row_data"]
                ),
            )
            quote["cannotBookAllowed"] = _may_cannot_book(user)
            if plan is not None and quote["action"] == "price":
                # Capacity and receipt shape, with the validators every funding write uses.
                # Nothing grows a receipt here: a debt that does not fit is refused. The ad
                # is read as planned, so the one-pot check counts a company row it takes.
                planned_rows = [row for row in ad_rows if str(row.get("id") or "") != ad_id]
                planned_rows.append({"type": "ads", "id": ad_id, "deleted": False, "data_json": json_dumps(plan)})
                ctx["validate_ad_plan"](plan, locked_receipts=locked, ad_rows=planned_rows, current_ad_id=ad_id)
                if quote["companyMinorUSD"]:
                    _refuse_overcommitted_receipt(receipt, debt_receipt_id, planned_rows, ctx["financial_row_data"])
            if plan is not None:
                assert_financial_period_open("ads", plan, conn=conn)
            shown = _visible_quote(quote, _receipt_visible(receipt_row, user))
            if not commit:
                return AdLegacyLydDebtResponse(committed=False, quote=AdLegacyLydDebtQuote(**shown))
            if quote["action"] == "review":
                raise HTTPException(status_code=409, detail=NEEDS_REVIEW)
            if plan is None:
                raise HTTPException(status_code=400, detail=BAD_RATE)
            # The save keeps exactly what the confirm showed: the record AND its company share. The share follows
            # the receipt's unassigned coverage, which a sibling old debt priced first, a coverage or a stop moves.
            if (int(body.expectedRecordMinorUSD) != int(quote["recordMinorUSD"])
                    or expected_company != int(quote["companyMinorUSD"])):
                raise HTTPException(status_code=409, detail=QUOTE_CHANGED)
            if quote["capped"] and not body.acknowledgeCapped:
                raise HTTPException(status_code=409, detail=CAPPED_NOT_ACKNOWLEDGED)

            saved = ctx["clothes_write_row"](conn, ad_row, plan)
            if quote["companyMinorUSD"]:
                record_coverage_assignment(
                    conn, actor_id=actor_id, ad_id=ad_id, customer_id=str(ad.get("customerId") or ""),
                    receipt_id=debt_receipt_id, amount_minor=quote["companyMinorUSD"], trigger="legacyLydDebt", ctx=ctx,
                )
            ctx["financial_insert_marker"](
                conn, ctx["ad_funding_markers"], IDEMPOTENCY_NAMESPACE, idem, actor_id, request_hash,
                {"adId": ad_id, "receiptId": debt_receipt_id, "quote": quote},
            )
            priced = quote["pricedMinorUSD"]
            metadata = {
                "action": quote["action"],
                "lydMinor": quote["lydMinor"],
                "lyd": _financial_usd(quote["lydMinor"]),
                "exchangeRate": quote["exchangeRate"],
                "pricedUSD": _financial_usd(priced) if priced is not None else None,
                "recordedUSD": _financial_usd(quote["recordMinorUSD"]),
                "companyUSD": _financial_usd(quote["companyMinorUSD"]),
                "receiptId": debt_receipt_id,
                "recordedAs": quote["recordedAs"],
                "releaseReason": quote["releaseReason"],
                "capped": quote["capped"],
            }
            if cannot_book:
                metadata["reason"] = reason
            # In the same transaction: a committed conversion or release always has its audit row.
            ctx["audit"](
                actor_id, "legacyLydDebt", "ads", ad_id,
                "Priced an old LYD ad debt" if quote["action"] == "price" else "Released an old LYD ad debt",
                metadata, conn=conn,
            )
            return AdLegacyLydDebtResponse(
                committed=True,
                quote=AdLegacyLydDebtQuote(**shown),
                ad=EntityResponse(**ctx["project_entity_media_for_user"](saved, user, include_media)),
            )

    return router
