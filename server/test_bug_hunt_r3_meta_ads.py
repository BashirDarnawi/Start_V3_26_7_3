"""Meta activity cursors never skip a window Meta was not asked about.

Round 3 of the bug hunt, server/meta_ads.py:
- the automatic sync stamped the account's fresh activity cursor on a
  media-repair row whose own activities were never requested;
- a manual Sync replaced the stored metaSyncedAt with the new snapshot's
  "now" before working out the activity window, so a row without a cursor
  asked Meta for the last two minutes only.

Everything is mocked; nothing here touches the network or a database.
"""
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

from server import meta_ads as meta


ACCOUNT = "123456789012345"
AD_A = "771234567800001"
AD_R = "771234567800002"


def iso(dt):
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def parse(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


class FakeClient:
    def __init__(self):
        self.activity_calls = []

    def list_account_activities(self, account_id, *, object_ids=(), since="", until="", max_pages=5):
        self.activity_calls.append({"account": account_id, "object_ids": list(object_ids),
                                    "since": since, "until": until})
        return [{"eventId": "evt-1", "objectId": AD_A}]

    def get_ad_snapshot(self, meta_ad_id):
        return {"metaAdId": meta_ad_id, "metaAdAccountId": ACCOUNT, "metaSyncedAt": iso(datetime.now(timezone.utc))}


def test_automatic_sync_does_not_advance_the_cursor_of_a_repair_row(monkeypatch):
    now = datetime.now(timezone.utc)
    old_cursor = iso(now - timedelta(days=3))
    recent = iso(now - timedelta(minutes=15))
    due = [
        {"adId": "repair", "version": 5, "metaAdId": AD_R, "metaAdAccountId": ACCOUNT,
         "metaActivityCursorAt": old_cursor, "metaSyncedAt": old_cursor, "needsMediaRepair": True},
        {"adId": "normal", "version": 7, "metaAdId": AD_A, "metaAdAccountId": ACCOUNT,
         "metaActivityCursorAt": recent, "metaSyncedAt": recent, "needsMediaRepair": False},
    ]
    client = FakeClient()
    applied = {}

    def fake_apply(ad_id, snapshot, **kwargs):
        applied[ad_id] = kwargs
        return {"id": ad_id}, False, []

    monkeypatch.setattr(meta, "load_meta_ads_config", lambda: SimpleNamespace(configured=True, sync_batch_size=20))
    monkeypatch.setattr(meta, "_server_token_matches", lambda config: False)
    monkeypatch.setattr(meta, "_meta_remote_backoff_remaining", lambda: 0)
    monkeypatch.setattr(meta, "get_meta_ads_client", lambda: client)
    monkeypatch.setattr(meta, "_due_meta_ads", lambda limit: due)
    monkeypatch.setattr(meta, "apply_meta_snapshot", fake_apply)

    meta._sync_due_meta_ads_unlocked()

    # The read was made for the normal row only (its objects, its short window).
    assert len(client.activity_calls) == 1
    assert client.activity_calls[0]["object_ids"] == [AD_A]
    assert parse(client.activity_calls[0]["since"]) > now - timedelta(hours=1)
    # The normal row gets the activities and the fresh cursor.
    assert applied["normal"]["activity_cursor_at"]
    assert applied["normal"]["meta_activities"]
    # The repair row was never asked about: its 3-day-old cursor must stay.
    assert applied["repair"]["activity_cursor_at"] is None
    assert applied["repair"]["meta_activities"] == []


def test_manual_sync_window_starts_at_the_stored_last_sync(monkeypatch):
    now = datetime.now(timezone.utc)
    last_sync = now - timedelta(hours=1)
    stored = {"metaAdId": AD_A, "metaAdAccountId": ACCOUNT, "metaSyncedAt": iso(last_sync),
              "metaAdCreatedTime": iso(now - timedelta(days=2))}
    snapshot = {"metaAdId": AD_A, "metaAdAccountId": ACCOUNT, "metaSyncedAt": iso(now),
                "metaAdCreatedTime": iso(now - timedelta(days=2))}
    client = FakeClient()

    activities, cursor = meta._snapshot_activity_context(client, snapshot, stored)

    assert cursor and activities
    since = parse(client.activity_calls[0]["since"])
    # Two minutes of overlap before the last real sync, not before "now".
    assert abs((since - (last_sync - timedelta(minutes=2))).total_seconds()) < 2
    assert stored["metaSyncedAt"] == iso(last_sync), "the stored row must not be mutated"


def test_first_link_still_reads_activities_from_the_snapshot_time():
    """No stored row yet: the snapshot's own times are the only ones there are."""
    now = datetime.now(timezone.utc)
    snapshot = {"metaAdId": AD_A, "metaAdAccountId": ACCOUNT, "metaSyncedAt": iso(now)}
    client = FakeClient()

    activities, cursor = meta._snapshot_activity_context(client, snapshot)

    assert cursor and len(client.activity_calls) == 1
    assert parse(client.activity_calls[0]["since"]) > now - timedelta(minutes=5)
