"""Partner "active pages" statistics say why nothing was scanned.

Round 4 of the bug hunt, server/meta_ads.py:
- with a Meta token but no ad-account allowlist the scan loop ran zero times
  and the dialog got an error-free "0 qualified pages", as if Meta had been
  asked. It now raises the same ``no_accounts`` error discovery uses.

Everything is mocked; nothing here touches the network or a database.
"""
import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

from server import meta_ads as meta


def _no_client():
    raise AssertionError("Meta must not be contacted when there is no account to scan")


def test_partner_stats_without_an_account_allowlist_report_the_reason(monkeypatch):
    saved = []
    monkeypatch.setattr(meta, "_load_partner_state", lambda: {})
    monkeypatch.setattr(meta, "_save_partner_state", lambda state: saved.append(state))
    monkeypatch.setattr(meta, "get_meta_ads_client", _no_client)
    config = SimpleNamespace(configured=True, allowed_account_ids=())
    monkeypatch.setattr(meta, "load_meta_ads_config", lambda: config)

    for refresh in (False, True):
        with pytest.raises(meta.MetaAdsError) as caught:
            meta.get_meta_partner_page_stats(refresh=refresh)
        assert caught.value.code == "no_accounts"
        assert caught.value.public_message == "No allowed Meta ad accounts are configured"
    assert saved == []  # nothing is written for a scan that never happened


def test_fresh_cached_partner_stats_are_still_served_without_an_allowlist(monkeypatch):
    page_id = "770000000000009"
    state = {
        "computedAtMs": meta.now_ms(),
        "computedAt": "2026-12-01T00:00:00Z",
        "pages": [{"pageId": page_id, "pageName": "Shop", "spendMinor": 12_000}],
    }
    monkeypatch.setattr(meta, "_load_partner_state", lambda: dict(state))
    monkeypatch.setattr(meta, "get_meta_ads_client", _no_client)
    config = SimpleNamespace(configured=True, allowed_account_ids=())

    stats = meta._compute_partner_page_stats(config, refresh=False)

    assert [row["pageId"] for row in stats["pages"]] == [page_id]
    assert stats["qualifiedCount"] == 1


def test_expired_partner_stats_are_kept_with_the_reason_when_there_is_no_allowlist(monkeypatch):
    page_id = "770000000000009"
    state = {
        "computedAtMs": 1,  # long expired
        "computedAt": "2026-01-01T00:00:00Z",
        "pages": [{"pageId": page_id, "pageName": "Shop", "spendMinor": 12_000}],
    }
    saved = []
    monkeypatch.setattr(meta, "_load_partner_state", lambda: dict(state))
    monkeypatch.setattr(meta, "_save_partner_state", lambda value: saved.append(value))
    monkeypatch.setattr(meta, "get_meta_ads_client", _no_client)
    config = SimpleNamespace(configured=True, allowed_account_ids=())

    for refresh in (False, True):
        stats = meta._compute_partner_page_stats(config, refresh=refresh)
        assert [row["pageId"] for row in stats["pages"]] == [page_id]
        assert stats["computedAt"] == "2026-01-01T00:00:00Z"
        assert stats["accountErrors"] == ["No allowed Meta ad accounts are configured"]
    assert saved == []
