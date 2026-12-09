"""Company coverage counts the paid rows an old Driver ad keeps only in mergedPaidAllocations.

Round 4 of the bug hunt, server/company_debt_coverage.py: ad_funded_minor summed
receiptAllocations only, so an old Not Paid Driver ad whose paid rows live only
in mergedPaidAllocations read as wholly unfunded, and the customer-level button
offered company money for dollars the customer had already paid.

Pure functions only; nothing here touches the network or a database.
"""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

from server import company_debt_coverage as coverage


PAID_DELIVERY = {"id": "D1", "recordType": "receipt", "status": "Paid", "isPaid": True}


def _lookup(receipt_id):
    return PAID_DELIVERY if receipt_id == "D1" else None


def _old_driver_ad(**overrides):
    ad = {
        "status": "Stopped",
        "amountUSD": 100,
        "spentUSD": 100,
        "paymentStatus": "Not Paid",
        "collectionMethod": "driver",
        "receiptAllocations": [],
        "dueAllocations": [],
        "mergedPaidAllocations": [{"receiptId": "R1", "amountUSD": 40}],
        "linkedDeliveryReceiptId": "D1",
    }
    ad.update(overrides)
    return ad


def test_the_fixture_is_a_coverable_driver_ad_once_its_delivery_is_paid():
    """Guards the test itself: without the merged rows the whole spend is coverable."""
    ad = _old_driver_ad(mergedPaidAllocations=[])
    assert coverage.coverable_ad_debt_detail(ad, receipt_lookup=_lookup) == ("coverable", 10000)


def test_merged_only_paid_rows_of_an_old_driver_ad_count_as_funding():
    ad = _old_driver_ad()
    assert coverage.ad_funded_minor(ad) == 4000
    assert coverage.coverable_ad_debt_detail(ad, receipt_lookup=_lookup) == ("coverable", 6000)
    assert coverage.coverable_ad_debt_minor(ad, receipt_lookup=_lookup) == 6000


def test_a_missing_receipt_allocations_key_reads_the_merged_rows_too():
    ad = _old_driver_ad()
    del ad["receiptAllocations"]
    assert coverage.ad_funded_minor(ad) == 4000


def test_merged_rows_that_pay_the_whole_spend_leave_nothing_to_cover():
    ad = _old_driver_ad(mergedPaidAllocations=[{"receiptId": "R1", "amountUSD": 100}])
    assert coverage.coverable_ad_debt_detail(ad, receipt_lookup=_lookup) == (
        "fully_funded_nothing_left_to_cover", 0)


def test_a_current_driver_ad_that_mirrors_both_arrays_is_counted_once():
    rows = [{"receiptId": "R1", "amountUSD": 40}]
    ad = _old_driver_ad(receiptAllocations=list(rows), mergedPaidAllocations=list(rows))
    assert coverage.ad_funded_minor(ad) == 4000


def test_an_in_shop_ad_does_not_read_merged_rows_as_extra_funding():
    """Only Driver rows kept paid money there; elsewhere receiptAllocations stays the one source."""
    ad = _old_driver_ad(collectionMethod="in_shop", linkedDeliveryReceiptId="")
    assert coverage.ad_funded_minor(ad) == 0
