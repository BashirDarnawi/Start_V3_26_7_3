"""Pure, side-effect-free financial reader helpers.

Extracted from server/main.py (which sat at its architecture-guard size cap)
so settlement logic has a focused home. Every function operates on plain
dicts — no database, no request context — and mirrors the frontend's money
readers. main.py imports these names back; the moved functions behave exactly
as before. Some functions are NEW here rather than moved:
_financial_rowless_driver_gap, _financial_unfunded_spend_is_debt,
_financial_shop_debt_link, _financial_ad_holds_due_promise,
_financial_topup_base_end and the trusted-rate LYD mirror helpers
(_financial_trusted_rate, _financial_legacy_lyd_due_minor,
_financial_unpriced_lyd_due, _financial_unpriced_lyd_debt and its parts
_financial_unpriced_lyd_figure / _financial_lyd_twin_anchored,
_financial_lyd_figure_live, _financial_drop_orphaned_lyd_twin,
_financial_note_lyd_figure_cleared, _financial_refund_lyd_fields); see their
docstrings.
"""

import re
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from typing import Any

from fastapi import HTTPException

MAX_FINANCIAL_AMOUNT = 10_000_000  # $10 million max for any single amount
MAX_EXCHANGE_RATE = 1000  # Maximum exchange rate (LYD per USD)
MIN_EXCHANGE_RATE = 0.001  # Minimum exchange rate


def _financial_minor(value: Any, field: str, *, allow_zero: bool = True) -> int:
    """Convert a stored/requested USD value to exact cents."""
    if isinstance(value, bool):
        raise HTTPException(status_code=400, detail=f"{field} must be a money amount")
    try:
        amount = Decimal(str(0 if value is None or value == "" else value))
    except (InvalidOperation, ValueError, TypeError):
        raise HTTPException(status_code=400, detail=f"Invalid {field}")
    if not amount.is_finite() or amount < 0 or amount > Decimal(str(MAX_FINANCIAL_AMOUNT)):
        raise HTTPException(status_code=400, detail=f"Invalid {field}")
    minor = int((amount * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    if not allow_zero and minor <= 0:
        raise HTTPException(status_code=400, detail=f"{field} must be greater than zero")
    return minor


def _financial_usd(minor: int) -> float:
    return float((Decimal(int(minor)) / Decimal(100)).quantize(Decimal("0.01")))


def _financial_outgoing(data: dict[str, Any]) -> int:
    transfers = data.get("transfers")
    if transfers is None:
        return 0
    if not isinstance(transfers, list):
        raise HTTPException(status_code=409, detail="Stored receipt transfers are invalid")
    total = 0
    for transfer in transfers:
        if not isinstance(transfer, dict):
            raise HTTPException(status_code=409, detail="Stored receipt transfer is invalid")
        total += _financial_minor(transfer.get("amountUSD"), "stored transfer")
    return total


def _financial_rows_from_allocation_map(values: dict[str, int]) -> list[dict[str, Any]]:
    """Return deterministic, exact-cent allocation rows from a minor-unit map."""
    return [
        {"receiptId": receipt_id, "amountUSD": _financial_usd(amount)}
        for receipt_id, amount in sorted(values.items())
        if amount > 0
    ]


def _financial_ad_effective_amount(ad: dict[str, Any]) -> int:
    """Amount that still needs funding after stop/refund reconciliation."""
    value = ad.get("spentUSD") if ad.get("spentUSD") is not None else ad.get("amountUSD")
    return _financial_minor(value, "ad settlement amount")


def _financial_receipt_transferable(data: dict[str, Any]) -> bool:
    status = str(data.get("status") or "")
    return status not in {"Canceled", "Lost", "Destroyed"} and (
        status == "Paid" or data.get("isPaid") is True
    )


def _financial_destroyed_receipt_create_error(data: dict[str, Any]) -> str | None:
    """Reject any DESTROYED receipt that is more than a locked number.

    A destroyed receipt records a torn, never-used paper receipt: only its
    number may carry meaning, so nobody can ever record a payment with it.
    Any money, customer, payment or delivery field would let the locked
    number re-enter the books later.
    """
    if str(data.get("status") or "") != "Destroyed":
        return None
    number = str(data.get("finalReceiptNo") or "").strip() or str(
        data.get("serialNumber") or ""
    ).strip()
    if not number:
        return "A destroyed receipt needs the paper receipt number"
    if data.get("isPaid"):
        return "A destroyed receipt cannot be paid"
    if str(data.get("customerId") or "").strip():
        return "A destroyed receipt cannot belong to a customer"
    if str(data.get("tempReceiptNo") or "").strip():
        return "A destroyed receipt cannot use a delivery temp number"
    if str(data.get("deliveryStatus") or "").strip() or str(data.get("deliveryPersonId") or "").strip():
        return "A destroyed receipt cannot have a delivery"
    for key in ("amountUSD", "amountLocal", "debtAmountUSD", "debtAmountLocal"):
        if _financial_minor(data.get(key), "destroyed receipt amount") != 0:
            return "A destroyed receipt cannot hold money"
    if isinstance(data.get("payments"), list) and data.get("payments"):
        return "A destroyed receipt cannot hold payments"
    return None


def _financial_rate(value: Any) -> Decimal:
    try:
        rate = Decimal(str(value))
    except (InvalidOperation, ValueError, TypeError):
        rate = Decimal(1)
    if not rate.is_finite() or rate <= 0 or rate > Decimal(str(MAX_EXCHANGE_RATE)):
        rate = Decimal(1)
    return rate


def _financial_trusted_rate(raw_rate: Any) -> Decimal | None:
    """A stored rate that really prices LYD, else None.

    _financial_rate falls back to 1 for a missing or junk value (and the ad
    writer stores that 1.0 for an unset rate), and validate_exchange_rate
    clamps a blank or zero rate up to MIN_EXCHANGE_RATE (0.001) before storing
    it. None of these says what the money was worth, so none may convert it.
    _financial_due_total asks this for a receipt's LYD debt, and
    _financial_legacy_lyd_due_minor for an ad's LYD due mirror.
    """
    rate = _financial_rate(raw_rate)
    if (
        raw_rate is None
        or str(raw_rate) == ""
        or rate <= Decimal(str(MIN_EXCHANGE_RATE))
        or rate == Decimal(1)
    ):
        return None
    return rate


def _financial_due_total(data: dict[str, Any]) -> int:
    """The receipt's capacity — ONE number, whichever pool is asking.

    Before collection a delivery receipt is worth the debt the driver will collect.
    Once collected it is worth what was ACTUALLY collected (amountUSD); the debt fields
    survive only as history. Reading the frozen debt as a capacity of its own after
    collection is what let one receipt advertise its money twice — once as due credit and
    once as paid balance — so two ads could each spend the same note. Over-collecting
    legitimately adds real balance; re-reading the stale debt invents it.
    """
    if bool(data.get("isPaid")) or str(data.get("status") or "") == "Paid":
        # A settled receipt's amountUSD is CUSTOMER cash only. Company-covered
        # dollars are equally real pot money (they keep funding the ads they
        # covered), so the pot is their sum — otherwise settling a covered
        # receipt would make its own committed allocations exceed capacity.
        covered_minor = (
            _financial_minor(data.get("companyCoveredUSD"), "stored companyCoveredUSD")
            if data.get("companyCoveredUSD") is not None
            else 0
        )
        return _financial_minor(data.get("amountUSD"), "receipt due amount") + covered_minor
    status_detail = data.get("statusDetail") if isinstance(data.get("statusDetail"), dict) else {}
    not_paid_collection = str(status_detail.get("notPaidCollection") or "").strip().lower()
    # An office receipt already records its promised credit directly in USD.
    # Re-deriving it through LYD can introduce a one-cent rounding difference
    # between the receipt card and the amount the server lets an ad reserve.
    # A legacy Delivered receipt can still carry an office marker, but its
    # amountUSD is collected cash; its explicit debt fields remain the gross.
    if (
        not_paid_collection in {"office", "in_shop", "shop"}
        and str(data.get("deliveryStatus") or "").strip().lower() != "delivered"
    ):
        return _financial_minor(data.get("amountUSD"), "receipt due amount")
    local_value = data.get("debtAmountLocal")
    if local_value is None:
        local_value = data.get("amountLocal")
    local = _financial_minor(local_value, "receipt due amount")
    usd_value = data.get("debtAmountUSD")
    if usd_value is None:
        usd_value = data.get("amountUSD")
    usd_minor = _financial_minor(usd_value, "receipt due amount")
    # NEVER divide the local amount by an invented rate. _financial_rate falls
    # back to 1 for junk, and validate_exchange_rate CLAMPS a blank/zero rate
    # up to MIN_EXCHANGE_RATE (0.001) before storing it — so a 500 LYD debt
    # with no Rate 2 used to divide by 0.001 and advertise $500,000 of
    # spendable ad credit. The receipt's own USD figure is the truthful
    # answer whenever it exists; only a rate we actually trust may convert.
    if usd_minor > 0:
        return usd_minor
    rate = _financial_trusted_rate(data.get("exchangeRate"))
    if local > 0 and rate is not None:
        return int((Decimal(local) / rate).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    return usd_minor


def _financial_ad_payment_status(ad: dict[str, Any] | None) -> str:
    """Return the canonical payment state for current and historical ads.

    ``paymentStatus`` is authoritative when it contains a recognized value.
    Older imports used spaces, hyphens, ``unpaid`` and typographic apostrophes,
    while still older rows only have the compatibility ``isPaid`` boolean.
    Records predating both fields were created before unpaid ads existed, so
    their historical default remains Paid.
    """
    data = ad if isinstance(ad, dict) else {}
    raw_status = str(data.get("paymentStatus") or "").strip().lower()
    normalized = re.sub(r"[‘’']", "", raw_status)
    normalized = re.sub(r"[\s-]+", "_", normalized)
    normalized = re.sub(r"_+", "_", normalized)

    if normalized == "paid":
        return "paid"
    if normalized in {"not_paid", "notpaid", "unpaid"}:
        return "not_paid"
    if normalized in {"wont_pay", "wontpay"}:
        return "wont_pay"

    is_paid = data.get("isPaid")
    if isinstance(is_paid, bool):
        return "paid" if is_paid else "not_paid"
    return "paid"


def _financial_allocation_map(raw: Any) -> dict[str, int]:
    result: dict[str, int] = {}
    if not isinstance(raw, list):
        return result
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        receipt_id = str(entry.get("receiptId") or "")
        if not receipt_id:
            continue
        result[receipt_id] = result.get(receipt_id, 0) + _financial_minor(
            entry.get("amountUSD"), "stored allocation"
        )
    return result


def _financial_legacy_due_receipt_id(ad: dict[str, Any]) -> str:
    """Receipt represented by the scalar dueAmountToUse* legacy mirror.

    Delivery rows historically used linkedDeliveryReceiptId.  In-Shop rows
    used receiptId instead, so treating the driver field as the only identity
    loses real customer debt when old rows are stopped, refunded or restored.
    The oldest driver rows predate linkedDeliveryReceiptId entirely and stored
    the delivery receipt in receiptId; the settlement predicate and the ad
    form both honor that fallback, so the due reader must speak for the same
    money — otherwise capacity checks ignore a promise settlement converts.
    """
    if _financial_ad_payment_status(ad) == "not_paid":
        method = str(ad.get("collectionMethod") or "")
        if method == "in_shop":
            return str(ad.get("receiptId") or "")
        if method == "driver" and not str(ad.get("linkedDeliveryReceiptId") or ""):
            return str(ad.get("receiptId") or "")
    return str(ad.get("linkedDeliveryReceiptId") or "")


def _financial_ad_general_usage(ad: dict[str, Any], receipt_id: str) -> int:
    """Mirror getReceiptUsageStats, including legacy records."""
    receipt_map = _financial_allocation_map(ad.get("receiptAllocations"))
    receipt_sum = receipt_map.get(receipt_id, 0)
    explicit = (
        receipt_sum
        + _financial_ad_due_usage(ad, receipt_id)
        + _financial_ad_company_usage(ad, receipt_id)
    )
    if explicit > 0:
        return explicit
    if (
        isinstance(ad.get("receiptAllocations"), list)
        or isinstance(ad.get("dueAllocations"), list)
        or isinstance(ad.get("companyFundingAllocations"), list)
    ):
        return 0
    references = {
        str(ad.get("fundingReceiptId") or ""),
        str(ad.get("receiptId") or ""),
        str(ad.get("linkedDeliveryReceiptId") or ""),
    }
    if receipt_id not in references:
        return 0
    fallback = ad.get("spentUSD") if ad.get("spentUSD") is not None else ad.get("amountUSD")
    return _financial_minor(fallback, "stored legacy ad amount")


def _financial_legacy_lyd_due_minor(
    ad: dict[str, Any], field: str = "stored due allocation"
) -> int:
    """The ad's dueAmountToUseLYD mirror in exact USD cents, at a TRUSTED ad rate.

    A mirror no trusted rate can price is 0 here: provenance, not money (the
    0.001 sentinel once advertised $500,000 of debt). The due reader, the
    refund fold and both halves of the settle cascade convert through this one
    function. They used to carry their own copies, and when round 12 fixed only
    the reader, a refund or a settlement still booked 50 LYD as $50 whenever
    the ad's rate was missing.
    """
    local = _financial_minor(ad.get("dueAmountToUseLYD"), field)
    if not local:
        return 0
    rate = _financial_trusted_rate(ad.get("exchangeRate"))
    if rate is None:
        return 0
    return int((Decimal(local) / rate).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def _financial_unpriced_lyd_due(ad: dict[str, Any]) -> bool:
    """True when the ad's legacy debt lives ONLY in an LYD mirror that no
    trusted rate can price.

    The server's readers count such a mirror as $0 and nothing may convert it
    (docs/DATA_COMPATIBILITY.md: unknown historical rates need review), yet it
    is still the debt's only record: _financial_refund_lyd_fields decides when
    a refund may clear it.
    """
    if not ad.get("dueAmountToUseLYD") or _financial_trusted_rate(ad.get("exchangeRate")) is not None:
        return False
    return (
        bool(_financial_legacy_due_receipt_id(ad))
        and not _financial_allocation_map(ad.get("dueAllocations"))
        and _financial_minor(ad.get("dueAmountToUseUSD"), "stored due allocation") == 0
        and _financial_minor(ad.get("dueAmountToUseLYD"), "stored due allocation") > 0
    )


def _financial_unpriced_lyd_figure(ad: dict[str, Any]) -> str:
    """Receipt id of a Not Paid Driver/In-Shop ad's LYD-only figure no trusted rate prices, else "".

    The figure alone, whether or not a stop baseline twins it (see
    _financial_unpriced_lyd_debt). Never raises: junk reads as no figure.
    """
    try:
        if (
            not isinstance(ad, dict)
            or _financial_ad_payment_status(ad) != "not_paid"
            or str(ad.get("collectionMethod") or "") not in {"driver", "in_shop"}
            or not _financial_unpriced_lyd_due(ad)
        ):
            return ""
        return _financial_legacy_due_receipt_id(ad)
    except (HTTPException, TypeError, ValueError, ArithmeticError):
        return ""


def _financial_lyd_twin_anchored(ad: dict[str, Any], receipt_id: str) -> bool:
    """Does the ad's stored stop baseline hold this receipt's share in USD (a due row or dueLegacy)?

    A stop made before 2026-07-23 froze an LYD-only debt in USD there and left the
    live dueAmountToUseLYD behind as its twin, not a second debt. Junk baseline
    money reads as anchored, so it never turns a row into a guarded debt.
    """
    baseline = ad.get("stopAllocationBaseline") if isinstance(ad, dict) else None
    if not isinstance(baseline, dict) or not receipt_id:
        return False
    try:
        return _financial_allocation_map(baseline.get("due")).get(receipt_id, 0) > 0 or (
            str(baseline.get("dueLegacyReceiptId") or receipt_id) == receipt_id
            and _financial_minor(baseline.get("dueLegacy"), "stop baseline legacy due") > 0
        )
    except (HTTPException, TypeError, ValueError, ArithmeticError):
        return True


def _financial_unpriced_lyd_debt(ad: dict[str, Any]) -> str:
    """Receipt id of a Not Paid ad's LYD-only debt that no trusted rate prices, else "" (u1#3).

    The writers that re-plan funding (stop, relink, edit, unsettle) used to zero or
    detach this figure, its only record. They now refuse while this returns a
    receipt, until POST /api/ads/{id}/legacy-lyd-debt (server/legacy_lyd_debt.py)
    prices it into a dollar row or releases it. A stop made before 2026-07-23 that
    already froze the debt in USD in its baseline left the live LYD as a twin of
    that baseline, not a second debt: no match. Pure and never raises: junk money
    fields (text, negative, boolean) read as no match, so one corrupt legacy row can
    only ever affect itself.
    """
    receipt_id = _financial_unpriced_lyd_figure(ad)
    return "" if not receipt_id or _financial_lyd_twin_anchored(ad, receipt_id) else receipt_id


def _financial_lyd_figure_live(ad: dict[str, Any]) -> bool:
    """Is the ad's dueAmountToUseLYD money that something counts or guards (u1#3)?

    Either the due reader counts it (no due row, a $0 USD mirror, a receipt to
    count it on and a trusted rate: _financial_ad_due_usage's legacy branch), or
    it is the unpriced debt the funding writers refuse over
    (_financial_unpriced_lyd_debt). A figure that is neither (left on a Paid or
    Won't Pay ad, detached from its receipt by an older edit, or shadowed by due
    rows that speak for the money) is no debt any reader sees, and no ordinary
    edit may turn it into one (legacy_lyd_debt.settle_lyd_figure_after_edit).
    Never raises: junk reads as not live.
    """
    if not isinstance(ad, dict):
        return False
    if _financial_unpriced_lyd_debt(ad):
        return True
    try:
        return (
            bool(_financial_legacy_due_receipt_id(ad))
            and not _financial_allocation_map(ad.get("dueAllocations"))
            and _financial_minor(ad.get("dueAmountToUseUSD"), "stored due allocation") == 0
            and _financial_legacy_lyd_due_minor(ad) > 0
        )
    except (HTTPException, TypeError, ValueError, ArithmeticError):
        return False


def _financial_drop_orphaned_lyd_twin(before: dict[str, Any], after: dict[str, Any]) -> None:
    """Zero ``after``'s live LYD twin when this write consumed the baseline share it twins (u1#3).

    A settle (or a delivery completion, even one that books no cash) moves a twin's
    frozen baseline share into the baseline's paid pool, and a receipt coverage of
    a rowless Driver ad lowers it: the twin then mirrors nothing, and kept it reads
    as a second, unpriced debt that refuses the ad's next stop. Writers call this
    on the row they are about to save; a figure that was no twin is left alone.
    """
    receipt_id = _financial_unpriced_lyd_figure(before)
    if (
        receipt_id
        and _financial_lyd_twin_anchored(before, receipt_id)
        and not _financial_lyd_twin_anchored(after, receipt_id)
        and _financial_unpriced_lyd_figure(after) == receipt_id
    ):
        after["dueAmountToUseLYD"] = 0.0


OLD_LYD_DEBT_FIELD = "Old LYD Debt"  # the edit-history field of every record of the figure (u1#3)
OLD_LYD_DEBT_REASON_FIELD = "Old LYD Debt Release Reason"
# Why a write other than the old-debt route or an ordinary edit cleared the figure. Stored in English; the
# history viewer shows each in Arabic (_EDIT_HISTORY_AR, src/13-filters-helpers.js): keep the two in step.
LYD_FIGURE_CAUSES = {
    "receipt_closed": "Receipt canceled or lost",
    "receipt_paid": "Receipt paid; a stop had already kept this debt in dollars",
    "company_coverage": "Covered by the company; a stop had already kept this debt in dollars",
}


def _financial_note_lyd_figure_cleared(
    before: dict[str, Any], after: dict[str, Any], cause: str, *, actor_name: str = ""
) -> int:
    """Keep in ``after``'s edit history the old dinar figure this write cleared; its cents, else 0 (u1#3).

    docs/DATA_COMPATIBILITY.md: the figure stays in the ad's edit history. The old-debt
    route and an ordinary edit record their own clearing (server/legacy_lyd_debt.py);
    a receipt cancel ("receipt_closed") and the twin drops of a settle or delivery
    completion ("receipt_paid") or a receipt coverage ("company_coverage") call this on
    the row they are about to save. It appends an "Old LYD Debt" change ("50.00 LYD" to
    "0.00 LYD") and its cause, by ``actor_name`` or "System". The figure is the LYD-only
    mirror no trusted rate prices (_financial_unpriced_lyd_figure) or, for the cancel,
    an active refund's stash of it. A twin drop records only a twin, whichever line of
    the writer cleared it (a settle that funds the ad in full flips it Paid and clears
    the mirror itself). A priced mirror the readers counted went with its receipt like
    a due row and is not this figure. Never raises: junk reads as nothing cleared.
    """
    if not isinstance(before, dict) or not isinstance(after, dict) or cause not in LYD_FIGURE_CAUSES:
        return 0
    try:
        receipt_id = _financial_unpriced_lyd_figure(before)
        if (
            receipt_id
            and (cause == "receipt_closed" or _financial_lyd_twin_anchored(before, receipt_id))
            and _financial_minor(after.get("dueAmountToUseLYD"), "stored due allocation") == 0
        ):
            lyd = _financial_minor(before.get("dueAmountToUseLYD"), "stored due allocation")
        elif (
            cause == "receipt_closed"
            and str(before.get("refundType") or "None") in {"Full", "Partial"}
            and _financial_minor(after.get("refundDueLegacyLYD"), "stored refund legacy due") == 0
        ):
            lyd = _financial_minor(before.get("refundDueLegacyLYD"), "stored refund legacy due")
        else:
            return 0
    except (HTTPException, TypeError, ValueError, ArithmeticError):
        return 0
    if lyd <= 0:
        return 0
    history = list(after.get("editHistory")) if isinstance(after.get("editHistory"), list) else []
    history.append({
        "editedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "editedBy": " ".join(str(actor_name or "").split())[:120] or "System",
        "changes": [
            {"field": OLD_LYD_DEBT_FIELD, "from": f"{Decimal(lyd) / Decimal(100):.2f} LYD", "to": "0.00 LYD"},
            {"field": OLD_LYD_DEBT_REASON_FIELD, "from": "—", "to": LYD_FIGURE_CAUSES[cause]},
        ],
    })
    after["editHistory"] = history
    after["editCount"] = len(history)
    return lyd


def _financial_refund_lyd_fields(
    existing: dict[str, Any], *, folded: bool, refund_active: bool, releases_all: bool
) -> dict[str, Any]:
    """The LYD mirror fields a refund save stores (refundDueLegacyLYD only when set).

    A refund with a due baseline (``folded``: the mirror was folded into it, or
    sits beside the due rows the writers keep it equal to) clears the mirror as
    always, because the baseline rows carry that money. A mirror no trusted rate
    can price was NOT folded, and the readers count it as $0:
    - a refund that releases the ad's whole spend (Full, or a Partial of all
      of it) clears it. None of the debt is left whatever the rate was, so
      clearing guesses nothing. Keeping it left a phantom debt on a Canceled
      ad that the client's receipt readers (they fall back to the receipt's
      rate) charged to the receipt forever. The exact stored figure goes into
      refundDueLegacyLYD;
    - a Partial refund keeps it as stored: what is still owed cannot be
      priced, and clearing it would erase the debt's only record;
    - an undo (refundType None) or a step back to Partial puts the stashed
      figure back, so the round trip loses nothing.
    Like the refund baselines, refundDueLegacyLYD counts only inside an active
    refund (``refund_active``); a stale copy beside refundType None is ignored.
    Only this refund path writes it: the ad writers strip it from requests.
    """
    if folded:
        return {"dueAmountToUseLYD": 0.0}
    stashed = existing.get("refundDueLegacyLYD") if refund_active else None
    if stashed is not None and _financial_minor(stashed, "stored refund legacy due") > 0:
        figure = stashed
    elif _financial_unpriced_lyd_due(existing):
        figure = existing.get("dueAmountToUseLYD")
    else:
        return {"dueAmountToUseLYD": 0.0}
    if releases_all:
        return {"dueAmountToUseLYD": 0.0, "refundDueLegacyLYD": figure}
    return {"dueAmountToUseLYD": figure}


def _financial_ad_due_usage(ad: dict[str, Any], receipt_id: str) -> int:
    due_map = _financial_allocation_map(ad.get("dueAllocations"))
    due = due_map.get(receipt_id, 0)
    if due > 0:
        return due
    # The scalar mirror is standalone money ONLY for rowless ads. Once due
    # rows exist the writers keep dueAmountToUse* equal to their sum, so
    # attributing it to the linked receipt as well would count the same
    # dollars on two receipts at once.
    if due_map:
        return 0
    if _financial_legacy_due_receipt_id(ad) != receipt_id:
        return 0
    direct = _financial_minor(ad.get("dueAmountToUseUSD"), "stored due allocation")
    if direct:
        return direct
    return _financial_legacy_lyd_due_minor(ad)  # trusted ad rate only (same rule as _financial_due_total)


def _financial_ad_holds_due_promise(ad: dict[str, Any], receipt_id: str) -> bool:
    """Does this ad owe due on the receipt now, or can it put due back there?

    A stop at $0 or a full refund empties the live due rows, but the frozen
    stop/refund baseline keeps the promise: a later re-stop or refund undo
    rebuilds due rows from it. Code that must find every ad still leaning on
    a receipt (canceling it) asks this instead of _financial_ad_due_usage.
    The baselines are read exactly like the paid-settle discovery and the
    bounded startup scan read them. Discovery only: a frozen baseline is not
    committed money, so no balance or capacity reader may count it.

    An LYD-only debt no trusted rate prices (_financial_unpriced_lyd_debt), and a
    Full/Partial refund's stash of one (refundDueLegacyLYD), lean on the receipt
    too although the readers count them as $0: a canceled receipt carries no debt
    at any rate, so the cancel may clear them without guessing a rate (u1#3).
    """
    if _financial_ad_due_usage(ad, receipt_id) > 0:
        return True
    if receipt_id and _financial_unpriced_lyd_debt(ad) == receipt_id:
        return True
    try:
        if (
            str(ad.get("refundType") or "None") in {"Full", "Partial"}
            and receipt_id
            and _financial_legacy_due_receipt_id(ad) == receipt_id
            and _financial_minor(ad.get("refundDueLegacyLYD"), "stored refund legacy due") > 0
        ):
            return True
    except HTTPException:
        pass  # a junk stash is no money and never blocks the cancel
    stop_baseline = ad.get("stopAllocationBaseline")
    if isinstance(stop_baseline, dict):
        if _financial_allocation_map(stop_baseline.get("due")).get(receipt_id, 0) > 0:
            return True
        legacy_receipt_id = str(
            stop_baseline.get("dueLegacyReceiptId")
            or _financial_legacy_due_receipt_id(ad)
            or ""
        )
        if legacy_receipt_id == receipt_id and _financial_minor(
            stop_baseline.get("dueLegacy"), "stop baseline legacy due"
        ) > 0:
            return True
    return _financial_allocation_map(ad.get("refundDueBaseline")).get(receipt_id, 0) > 0


def _financial_ad_company_usage(ad: dict[str, Any], receipt_id: str) -> int:
    """Pot money on this receipt that the COMPANY paid for this ad.

    Company coverage moves an ad's due row into companyFundingAllocations:
    same dollars in the pot, different payer. If capacity checks ignored this
    pool, every covered dollar would look free again and could be committed
    to a second ad while the customer only ever owed it once.
    """
    return _financial_allocation_map(ad.get("companyFundingAllocations")).get(receipt_id, 0)


def _financial_ad_direct_coverage(ad: dict[str, Any]) -> int:
    """Company money covering this ad's RECEIPT-LESS spend (customer-level
    coverage). Not receipt-pot money — never part of any receipt's committed
    sum — but it counts as provided funding when deciding fully_funded."""
    if ad.get("companyDirectCoverageUSD") is None:
        return 0
    return _financial_minor(
        ad.get("companyDirectCoverageUSD"), "stored companyDirectCoverageUSD"
    )


def _financial_ad_explicit_usage(ad: dict[str, Any], receipt_id: str) -> int:
    """Money this ad EXPLICITLY commits against a receipt, from any pool.

    Allocation rows (paid + due + company-funded) plus the legacy due mirror, which only
    speaks for an ad that has no due row for this receipt. Unlike
    _financial_ad_general_usage there is NO whole-ad fallback: that fallback charges a
    pre-allocation ad's entire spend against any receipt it merely REFERENCES, and a
    driver-collected ad references its delivery receipt while being funded by the
    customer's cash, not by the receipt's credit.
    """
    paid_rows = _financial_allocation_map(ad.get("receiptAllocations")).get(receipt_id, 0)
    # The due reader covers modern allocation rows plus both historical debt
    # mirrors: driver links used linkedDeliveryReceiptId, while old In-Shop
    # rows used receiptId.  Positive legacy debt is a real commitment; a bare
    # zero-debt link remains provenance only.
    return (
        paid_rows
        + _financial_ad_due_usage(ad, receipt_id)
        + _financial_ad_company_usage(ad, receipt_id)
    )


def _financial_ad_committed(ad: dict[str, Any], receipt_id: str) -> int:
    """The money this ad TRULY commits against a receipt — the number the capacity
    check must count for every OTHER ad.

    Explicit rows + due mirror first (that already covers modern and legacy-due ads).
    Only a ROWLESS, genuinely receipt-funded ad falls back to its whole spend. A
    not_paid/driver ad is excluded from that fallback: its receiptId points at the
    delivery receipt for linkage, but it is funded by the customer's CASH, so charging
    its amountUSD here would be the same phantom commitment the due reader had to drop.
    Sits between _financial_ad_explicit_usage (misses legacy PAID ads -> lets a self-draw
    through) and _financial_ad_general_usage (charges cash-driver ads -> false-blocks).
    """
    explicit = _financial_ad_explicit_usage(ad, receipt_id)
    if explicit > 0:
        return explicit
    if (
        isinstance(ad.get("receiptAllocations"), list)
        or isinstance(ad.get("dueAllocations"), list)
        or isinstance(ad.get("companyFundingAllocations"), list)
    ):
        return 0
    if _financial_ad_payment_status(ad) == "not_paid" and str(ad.get("collectionMethod") or "") in {"driver", "in_shop"}:
        return 0
    references = {
        str(ad.get("fundingReceiptId") or ""),
        str(ad.get("receiptId") or ""),
        str(ad.get("linkedDeliveryReceiptId") or ""),
    }
    if receipt_id not in references:
        return 0
    fallback = ad.get("spentUSD") if ad.get("spentUSD") is not None else ad.get("amountUSD")
    return _financial_minor(fallback, "stored legacy ad amount")


def _financial_rowless_driver_gap(ad: dict[str, Any], receipt_id: str) -> int:
    """The UNFUNDED remainder of a not_paid driver ad linked to this delivery
    receipt with no due row for it — the live Meta-import shape.

    The ad's money is the customer's cash the driver collects through the
    delivery receipt: while the receipt is unpaid this is provenance, not a
    commitment (see _financial_ad_committed). The moment the receipt is PAID,
    that collected cash IS the receipt's balance, so settlement must convert
    this remainder into an explicit paid allocation — otherwise the receipt
    re-offers money that already belongs to its own linked ads.
    """
    if _financial_ad_payment_status(ad) != "not_paid":
        return 0
    if str(ad.get("collectionMethod") or "") != "driver":
        return 0
    if str(ad.get("linkedDeliveryReceiptId") or ad.get("receiptId") or "") != receipt_id:
        return 0
    # Only the MODERN writer shape (allocation arrays present, possibly empty)
    # qualifies. A pre-allocation legacy ad with no ledger keys at all keeps
    # its provenance-only meaning: its amount/spend fields are unreliable and
    # settling from them would mint money (pinned by the hardening tests).
    if not isinstance(ad.get("receiptAllocations"), list) and not isinstance(ad.get("dueAllocations"), list):
        return 0
    if _financial_allocation_map(ad.get("dueAllocations")):
        return 0
    if _financial_ad_due_usage(ad, receipt_id) > 0:
        return 0
    # EXACTLY the settlement side's amount basis (_financial_ad_effective_amount:
    # spentUSD, else amountUSD — nothing else), so the discovery predicate and
    # the settled amount can never diverge. driverBudgetUSD is a request-only
    # transient the writer never persists, so it must not widen discovery here.
    target = ad.get("spentUSD")
    if target is None:
        target = ad.get("amountUSD")
    target_minor = _financial_minor(target, "stored driver ad amount")
    # Company money already applied to this ad is provided funding too: the
    # coverage ledger recorded it as an expense, so the settle cascade must
    # never re-plan those dollars as customer cash and discovery must never
    # re-offer them. Counting only customer rows here wrote company coverage
    # into receiptAllocations at settle and left phantom debt on the card.
    funded = (
        sum(_financial_allocation_map(ad.get("receiptAllocations")).values())
        + _financial_allocation_map(ad.get("companyFundingAllocations")).get(receipt_id, 0)
        + _financial_ad_direct_coverage(ad)
    )
    return max(target_minor - funded, 0)


def _financial_unfunded_spend_is_debt(ad: dict[str, Any], payment_status: str) -> bool:
    """True when final spend above an ad's funding is simply customer debt.

    The stop/reconciliation funding cap exists for Paid ads: their rows ARE
    the budget, so spend above them was funded by nobody (409). A Not Paid
    Driver ad's budget is independent of its receipt funding by design (it
    may be only partly funded), and a Not Paid In Shop ad whose unpaid
    receipt was canceled keeps its original debt beside its paid rows.
    Capping either at its funding refused the real spend, so staff had to
    under-report it, while the same Driver ad with NO funding stopped at any
    spend. The stop plan still spends every funded cent and never draws a
    pool past its baseline; the rest stays owed on the ad. ``payment_status``
    is the one the stop saves, so a stop that records a Paid ad keeps the cap.
    """
    return payment_status == "not_paid" and str(ad.get("collectionMethod") or "") in {"driver", "in_shop"}


def _financial_shop_debt_link(ad: dict[str, Any]) -> str:
    """The unpaid receipt a Not Paid In Shop ad still owes through receiptId.

    Canceling that receipt clears receiptId but keeps the ad's debt, and the
    edit path keeps that debt and the paid rows only while receiptId is
    empty. Older edits stamped receiptId with the ad's own first PAID
    receipt, so the next edit fell through to the plain unpaid branch and was
    refused (400 "This unpaid ad cannot use receipt funding"). A receiptId
    naming one of the ad's own paid rows, with no due row and no legacy due
    mirror for it, is that stamp and not a debt link: answer "" so the row
    heals on its next edit. Any other receiptId is returned unchanged.
    """
    receipt_id = str(ad.get("receiptId") or "")
    if (
        receipt_id
        and _financial_allocation_map(ad.get("receiptAllocations")).get(receipt_id, 0) > 0
        and not any(_financial_allocation_map(ad.get("dueAllocations")).values())
        and _financial_ad_due_usage(ad, receipt_id) == 0
    ):
        return ""
    return receipt_id


def _financial_topup_base_end(ad: dict[str, Any]) -> str | None:
    """Return the ad's end date before any top-up (endDate minus every extension day), or None.

    A top-up save rebuilds endDate as initialEndDate + the extension days of
    the whole list, so initialEndDate must follow an end date moved in an
    ordinary edit, the way _financial_derive_ad re-derives initialAmountUSD.
    It did not: Edit Ad re-based it only while the list was non-empty, and the
    next money-only top-up silently put the old end date back. Only an ad that
    has top-ups or already carries initialEndDate gets one (a plain ad gains
    no field). None, so the stored value stays, when it cannot be worked out
    exactly: no or unreadable end date, or a stored extension that is not a
    whole number of days within what _financial_topups accepts. Same UTC "Z"
    form as main._iso_utc.
    """
    raw = ad.get("topUps")
    topups = [row for row in raw if isinstance(row, dict)] if isinstance(raw, list) else []
    if not topups and "initialEndDate" not in ad:
        return None
    try:
        end = datetime.fromisoformat(str(ad.get("endDate") or "").strip().replace("Z", "+00:00"))
        days = [int(row.get("extendDays", 0) or 0) for row in topups]
        if any(day < 0 or day > 36500 for day in days) or sum(days) > 36500:
            return None
        if end.tzinfo is None:
            end = end.replace(tzinfo=timezone.utc)
        return (end - timedelta(days=sum(days))).astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    except (TypeError, ValueError, OverflowError):
        return None


def _financial_confirmed_remaining_minor(ad: dict[str, Any] | None) -> int | None:
    """Return the exact remainder covered by the saved customer confirmation."""
    if not ad or ad.get("remainingCustomerInformed") is not True:
        return None
    # Older/broken rows may have a confirmation without the spend that it
    # referred to. Treat that confirmation as unbound rather than silently
    # applying it to a newly entered amount.
    if ad.get("spentUSD") in (None, ""):
        return None
    amount_minor = _financial_minor(ad.get("amountUSD"), "confirmed ad amount")
    spent_minor = _financial_minor(ad.get("spentUSD"), "confirmed ad spend")
    return max(amount_minor - spent_minor, 0)


def _financial_clear_changed_remaining_confirmation(
    existing: dict[str, Any] | None, updated: dict[str, Any]
) -> None:
    """Clear a confirmation when an update changes the amount it described."""
    if not existing or existing.get("remainingCustomerInformed") is not True:
        return
    confirmed_remaining = _financial_confirmed_remaining_minor(existing)
    updated_amount = _financial_minor(updated.get("amountUSD"), "updated ad amount")
    updated_spent = _financial_minor(updated.get("spentUSD"), "updated ad spend")
    updated_remaining = max(updated_amount - updated_spent, 0)
    if (
        confirmed_remaining is None
        or updated_remaining <= 0
        or updated_remaining != confirmed_remaining
    ):
        updated["remainingCustomerInformed"] = False
        updated.pop("remainingCustomerInformedAt", None)
        updated.pop("remainingCustomerInformedBy", None)


def _financial_valid_rate(value: Any) -> Decimal | None:
    """Return a real LYD/USD rate without inventing the usual ``1`` fallback."""
    try:
        rate = Decimal(str(value))
    except (InvalidOperation, ValueError, TypeError):
        return None
    if (
        not rate.is_finite()
        or rate <= Decimal(str(MIN_EXCHANGE_RATE))
        or rate > Decimal(str(MAX_EXCHANGE_RATE))
    ):
        return None
    return rate


def _financial_status_aware_ad_spend(ad: dict[str, Any]) -> int:
    """Mirror the frontend's canonical current-spend calculation in cents."""
    status = str(ad.get("status") or "").strip().lower()
    if status in {"pending", "paused"}:
        return 0
    if status == "stopped" and "spentUSD" in ad:
        return _financial_minor(ad.get("spentUSD"), "stored stopped ad spend")
    if status in {"completed", "canceled", "cancelled", "lost"} and "spentUSD" in ad:
        return _financial_minor(ad.get("spentUSD"), "stored final ad spend")
    return _financial_minor(ad.get("amountUSD"), "stored ad amount")


def _financial_reduce_allocations(
    allocations: list[dict[str, Any]], amount_minor: int
) -> tuple[list[dict[str, Any]], int]:
    result = [dict(row) for row in allocations]
    remaining = int(amount_minor)
    for row in reversed(result):
        if remaining <= 0:
            break
        current = _financial_minor(row.get("amountUSD"), "allocation")
        returned = min(current, remaining)
        row["amountUSD"] = _financial_usd(current - returned)
        remaining -= returned
    return result, remaining


def _financial_proportional_plan(
    entries: list[tuple[str, str, int]], target_minor: int
) -> dict[tuple[str, str], int]:
    """Allocate exact cents by baseline share using deterministic remainders."""
    positive = [(pool, receipt_id, amount) for pool, receipt_id, amount in entries if amount > 0]
    total = sum(amount for _, _, amount in positive)
    if not positive or total <= 0:
        return {(pool, receipt_id): 0 for pool, receipt_id, _ in entries}
    target = min(max(int(target_minor), 0), total)
    plan: dict[tuple[str, str], int] = {}
    remainders: list[tuple[int, str, str]] = []
    assigned = 0
    for pool, receipt_id, amount in positive:
        quotient, remainder = divmod(amount * target, total)
        plan[(pool, receipt_id)] = quotient
        assigned += quotient
        remainders.append((remainder, pool, receipt_id))
    for _remainder, pool, receipt_id in sorted(
        remainders, key=lambda row: (-row[0], row[1], row[2])
    )[: target - assigned]:
        plan[(pool, receipt_id)] += 1
    for pool, receipt_id, _ in entries:
        plan.setdefault((pool, receipt_id), 0)
    return plan
