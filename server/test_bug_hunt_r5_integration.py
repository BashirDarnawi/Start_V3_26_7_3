"""Round 5 integration: the cross-file halves of round-5 fixes (2026-12-11).

Each fixer could edit only its own file; these are the other-file changes they asked for:
* #48 server half: a delivery receipt's number (a D# receipt, or one already Delivered) is the driver's
  paper number, never a legacy S-series number, so it cannot move the next re-issued S number (the
  client's receipt form already had this rule).
* #0 read-side half: a Studio results row that an older sync ended on Meta's zero "no end date" time
  (1970) reads as not ended, so a row whose re-read cannot happen (no token, campaign gone) is not
  settled from a stale "final" read.
* #106 siblings: the two Studio list routes answer a limit of more than 4,300 digits with 400 (int()
  refuses such a string: it was a 500), as the office alerts route now does.

Run: python -m pytest server/test_bug_hunt_r5_integration.py -q
"""

import os

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

import pytest
from fastapi import HTTPException

from server import receipt_serials
from server.systems.ads_studio import studio_jobs, studio_results, studio_support


def _row(**fields):
    base = {"f_serialnumber": "45873", "f_finalreceiptno": "45873", "f_tempreceiptno": None,
            "f_paymentmethod": "Libyana", "f_payments": '[{"method": "Libyana"}]', "f_status": "Paid",
            "f_deliverystatus": None}
    base.update(fields)
    return base


def test_48_the_scan_reads_the_delivery_status():
    assert "deliveryStatus" in receipt_serials.SCAN_FIELDS


def test_48_a_plain_s_group_receipt_with_bare_digits_still_counts_as_legacy():
    assert receipt_serials._legacy_s_digits(_row()) is True


@pytest.mark.parametrize("fields", [
    {"f_tempreceiptno": "D7"},                      # a D# delivery receipt
    {"f_deliverystatus": "Delivered"},               # delivered, its D# number already replaced
    {"f_tempreceiptno": " D12 ", "f_deliverystatus": "Delivered"},
])
def test_48_a_delivery_receipts_paper_number_never_sets_the_s_series(fields):
    assert receipt_serials._legacy_s_digits(_row(**fields)) is False


def test_48_destroyed_and_mixed_receipts_keep_their_old_answers():
    assert receipt_serials._legacy_s_digits(_row(f_status="Destroyed")) is False
    assert receipt_serials._legacy_s_digits(_row(f_payments='[{"method": "Libyana"}, {"method": "Cash (LYD)"}]',
                                                 f_paymentmethod="Split Payment")) is False


def test_0_a_row_ended_on_metas_zero_time_reads_as_not_ended():
    stored = {
        "campaignId": "cmp_1", "ownerId": "u1", "metaCampaignId": "120000000000001", "metaAdAccountId": "act_7771000001",
        "adsetEndTime": "1970-01-01T00:00:00Z", "campaignStopTime": "1970-01-01T00:00:00Z",
        "deliveryEndedAt": "1970-01-01T00:00:00Z", "deliveryEndedNoticedAt": "2026-10-05T10:00:00Z",
        "settleReadDueAt": "1970-01-03T00:00:00Z", "settleReadAt": "2026-10-05T10:00:00Z",
        "driftWatchUntil": "1970-01-29T00:00:00Z", "neverDelivered": True, "spendMinorUSD": 500,
    }
    out = studio_results.normalize_results(stored)
    for field in ("adsetEndTime", "campaignStopTime", "deliveryEndedAt", "deliveryEndedNoticedAt",
                  "settleReadDueAt", "settleReadAt", "driftWatchUntil"):
        assert out[field] is None, field
    assert out["neverDelivered"] is False
    assert out["spendMinorUSD"] == 500  # the money read stays


def test_0_a_real_end_and_its_final_read_stay():
    stored = {"campaignId": "cmp_2", "adsetEndTime": "2026-11-30T21:59:59Z", "campaignStopTime": None,
              "deliveryEndedAt": "2026-11-30T21:59:59Z", "settleReadDueAt": "2026-12-02T21:59:59Z",
              "settleReadAt": "2026-12-03T08:00:00Z", "driftWatchUntil": "2026-12-28T21:59:59Z", "neverDelivered": True}
    out = studio_results.normalize_results(stored)
    assert out["adsetEndTime"] == "2026-11-30T21:59:59Z" and out["deliveryEndedAt"] == "2026-11-30T21:59:59Z"
    assert out["settleReadAt"] == "2026-12-03T08:00:00Z" and out["neverDelivered"] is True


def test_0_only_the_zero_ad_set_time_goes_when_the_delivery_end_is_real():
    out = studio_results.normalize_results({"campaignId": "cmp_3", "adsetEndTime": "1970-01-01T00:00:00Z",
                                            "deliveryEndedAt": "2026-12-01T10:00:00Z", "settleReadAt": "2026-12-03T10:00:00Z"})
    assert out["adsetEndTime"] is None
    assert out["deliveryEndedAt"] == "2026-12-01T10:00:00Z" and out["settleReadAt"] == "2026-12-03T10:00:00Z"


@pytest.mark.parametrize("parse", [studio_jobs._parse_limit, studio_support._limit])
@pytest.mark.parametrize("raw", ["9" * 4301, "1" * 5000, "0" * 4400 + "5"])
def test_106_siblings_a_huge_limit_is_a_400_not_a_500(parse, raw):
    with pytest.raises(HTTPException) as caught:
        parse(raw)
    assert caught.value.status_code == 400


@pytest.mark.parametrize("parse", [studio_jobs._parse_limit, studio_support._limit])
def test_106_siblings_ordinary_limits_keep_working(parse):
    assert parse("1") == 1 and parse("10") == 10
    assert parse(None) >= 1 and parse("") >= 1
