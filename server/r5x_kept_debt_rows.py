"""Financial Details rows against the budget a receipt-less Not Paid + In Shop ad already has (bug hunt r5x #7).

Pure: no database and no request. main._financial_derive_ad prices the rows the edit carries with
main._financial_collection_payments (passed in here as ``price``) and asks whether they only echo the stored budget.
"""

from __future__ import annotations

from decimal import ROUND_FLOOR, Decimal, InvalidOperation
from typing import Any, Callable

from fastapi import HTTPException

# Dollar methods are priced amount x Rate 1 / Rate 2, the others amount / Rate 2 (as main._financial_collection_payments).
_USD_METHODS = frozenset({"USDT", "Bank Transfer (USD)", "Cash (USD)"})
Price = Callable[[Any], "tuple[list[dict[str, Any]], int]"]


def rows_echo_budget(
    payments: list[dict[str, Any]],
    rows_minor: int,
    budget_minor: int,
    ad: dict[str, Any] | None = None,
    price: Price | None = None,
) -> bool:
    """True when the rows only echo ``budget_minor`` (the rows Edit Ad opened with, sent back), not a new budget.

    ``payments`` and ``rows_minor`` are what main._financial_collection_payments returns, so the price
    is each row's cents rounded up plus the historical extra cent on a total with cents. The Edit Ad
    form re-sends an ad's stored rows, which price at (or round to) the stored budget. An ad with no stored rows (a
    debt kept after its receipt was canceled, a covered ad, a manual ad an older edit stripped) gets one
    row of amountLocal at the ad's rate. At any rate of 1 or more that row is worth the budget to within
    half a cent, but its price can be higher: $60.37 at 4.83 is 291.59 LYD, priced $60.39. An untouched
    save would have raised the debt, so a budget between the rows' exact value rounded down and their
    price is kept. Rows that move the value past that rounding set the budget.

    Rows priced exactly like the ones the form opened with (``ad``'s stored rows, else its amountLocal row) are an
    echo too, whatever the budget. A top-up that local mode (and the server before July 2026) put on an unpaid
    ad grew amountUSD but left its rows behind, and amountLocal in whole cents at a legacy rate far below 1
    cannot carry the budget back. Either would otherwise move the debt on an untouched save.
    """
    exact = sum(
        (Decimal(str(row["amount"])) * (Decimal(str(row["rate"])) if row["method"] in _USD_METHODS else 1))
        / Decimal(str(row["rate2"]))
        for row in payments
    )
    if int((Decimal(exact) * 100).to_integral_value(rounding=ROUND_FLOOR)) <= budget_minor <= rows_minor:
        return True
    return ad is not None and price is not None and rows_minor == _opened_rows_minor(ad, price)


def price_sent_rows(raw: Any, ad: dict[str, Any], price: Price) -> tuple[list[dict[str, Any]], int]:
    """``price(raw)``, except for a legacy stored row the pricing now refuses that the form sends back unchanged.

    A row typed wrong gets the same 400 as at creation. But Edit Ad re-sends an ad's stored rows as they are, so
    a row stored before the server checked rows (a dollar row with Rate 2 left at 0) would refuse every later edit.
    Rows equal to the stored ones in method, amount and rates count as left out instead: dropped, and the budget kept,
    as every edit of this ad did before.
    """
    try:
        return price(raw)
    except HTTPException:
        if _same_money_rows(raw, ad.get("collectionPayments")):
            return [], 0
        raise


def kept_rows(ad: dict[str, Any], price: Price) -> list[dict[str, Any]]:
    """``ad``'s stored rows as ``price`` cleans them, for an edit that leaves the rows out.

    The request's other omitted fields stay as stored, so its rows (and with them paymentMethod) do too. A legacy row
    the pricing refuses is dropped, as every edit of this ad did before, so it never turns a notes-only edit into a 400.
    """
    try:
        return price(ad.get("collectionPayments"))[0]
    except HTTPException:
        return []


def _opened_rows_minor(ad: dict[str, Any], price: Price) -> int:
    """The price of the rows Edit Ad opens with for ``ad``: its stored rows, else amountLocal at its rate (src/15-modals.js).

    That row has Rate 1 = 1, so it prices the same under any method. 0 when the pricing refuses the rows.
    """
    stored = ad.get("collectionPayments")
    rows = stored if isinstance(stored, list) and stored else [
        {"method": "Cash (LYD)", "amount": ad.get("amountLocal") or 0, "rate": 1, "rate2": ad.get("exchangeRate") or 0}
    ]
    try:
        return price(rows)[1]
    except HTTPException:
        return 0


def _same_money_rows(raw: Any, stored: Any) -> bool:
    """Row for row the same method, amount, Rate 1 and Rate 2 (both sides went through sanitize_json)."""
    if not (isinstance(raw, list) and isinstance(stored, list) and raw and len(raw) == len(stored)):
        return False
    try:
        return all(
            isinstance(sent, dict) and isinstance(kept, dict)
            and str(sent.get("method") or "").strip() == str(kept.get("method") or "").strip()
            and all(Decimal(str(sent.get(key) or 0)) == Decimal(str(kept.get(key) or 0)) for key in ("amount", "rate", "rate2"))
            for sent, kept in zip(raw, stored)
        )
    except (InvalidOperation, TypeError, ValueError):
        return False
