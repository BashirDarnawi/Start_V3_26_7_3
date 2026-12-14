"""Bug hunt round 5: the cached Connect key (server/meta_connection.py).

* ``_resolve`` read the connection row outside the cache lock and then always stored what it had read.
  An ``invalidate()`` that ran in between was overwritten by that older view. That covers POST /disconnect
  (key revoked, row deleted) and POST /accounts (a new selection saved). For the next 30 s
  ``active_token()`` handed out the deleted, revoked key, ``allowlist_required()`` stayed true and the old
  account selection stayed the allowlist. ``invalidate()`` now bumps a generation number, and a ``_resolve``
  that sees the number change keeps its read to itself, so the next caller reads the row again. The same
  applies to a read that fails meanwhile: it no longer pins the cleared cache ("no connection", so the
  hosting key) for the 5 s retry delay.

The interleaving is reproduced deterministically: the row read is wrapped so that the admin's change lands
right after the row is read and before ``_resolve`` stores its result. Nothing reaches Meta.
Run: python -m pytest server/test_bug_hunt_r5_meta_connection.py -q
"""

import base64
import os
import secrets
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from sqlalchemy import text

import server.meta_connection as mc
from server.db import db_conn, init_db

TAG = secrets.token_hex(4)
ENV_TOKEN = f"EAAGenvtoken{TAG}r5hostingkey"
STORED_TOKEN = f"EAAGstoredtoken{TAG}r5revokedondisconnect"
APP_ID = "123456789012345"
HOSTING_IDS = ("111", "222")


def _wipe_rows():
    init_db()
    with db_conn() as conn:
        conn.execute(text("DELETE FROM entities WHERE type='metaHealthState' AND id LIKE 'metaConnect%'"))
    mc.invalidate()


@pytest.fixture()
def env(monkeypatch):
    monkeypatch.setenv("ALBAYAN_META_ACCESS_TOKEN", ENV_TOKEN)
    monkeypatch.setenv("ALBAYAN_META_APP_SECRET", f"appsecret{TAG}r5")
    monkeypatch.setenv("ALBAYAN_META_APP_ID", APP_ID)
    monkeypatch.setenv(
        "ALBAYAN_META_CONNECTION_KEY", base64.urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii").rstrip("=")
    )
    _wipe_rows()
    yield monkeypatch
    _wipe_rows()


def _store(selected=("333",)):
    sealed = mc.encrypt_secret(STORED_TOKEN, mc.CONNECTION_ID)
    assert sealed is not None
    saved = mc.save_record(mc.CONNECTION_ID, {
        **sealed,
        "appId": APP_ID,
        "businessName": "R5 business",
        "availableAccounts": [{"id": "333", "name": "Shop A"}, {"id": "444", "name": "Shop B"}],
        "selectedAccountIds": list(selected),
    })
    assert saved is not None  # saving invalidates: the next caller reads the row


def _expire_ttl():
    """The cached view's 30 s run out, with no invalidate(): the next caller reads the row again."""
    with mc._CACHE_LOCK:
        mc._CACHE["at"] = time.monotonic() - mc.CACHE_TTL_SECONDS - 1


def _hook_first_read(monkeypatch, meanwhile, *, fail=False):
    """The first row read runs ``meanwhile`` (an admin's request) after the row was read and before _resolve
    stores what it read: the interleaving of a request landing between the two. With ``fail`` that read
    raises a database error instead of returning the row. Later reads are plain; the list counts them all."""
    real_read = mc._read_row
    reads = []

    def read(record_id):
        reads.append(record_id)
        if len(reads) > 1:
            return real_read(record_id)
        if fail:
            meanwhile()
            raise mc._ReadError()
        row = real_read(record_id)
        meanwhile()
        return row

    monkeypatch.setattr(mc, "_read_row", read)
    return reads


def _choose_444():
    """POST /accounts: a new selection is saved (update_record invalidates)."""
    saved = mc.update_record(mc.CONNECTION_ID, lambda current: {**current, "selectedAccountIds": ["444"]})
    assert saved is not None and saved["selectedAccountIds"] == ["444"]


def test_a_disconnect_landing_during_a_read_never_leaves_the_deleted_key_cached(env):
    _store()
    assert mc.active_token() == STORED_TOKEN  # the Meta worker has the stored key cached
    _expire_ttl()  # ... and its 30 s just ran out

    def disconnect():  # POST /disconnect: the row is deleted (invalidate), then the change hook invalidates
        assert mc.delete_record(mc.CONNECTION_ID) is True
        mc.invalidate()

    reads = _hook_first_read(env, disconnect)
    mc.active_token()  # the worker's call: its row read came before the delete
    assert len(reads) == 1

    # Before the fix the worker stored the deleted, revoked key over both invalidate() calls for 30 s more.
    assert mc.active_connection() is None
    assert mc.active_token() == ENV_TOKEN and mc.token_source() == "environment"
    assert mc.allowlist_required() is False and mc.reconnect_needed() is False
    assert mc.active_allowed_accounts(HOSTING_IDS) == HOSTING_IDS
    assert len(reads) == 2  # read again once, then cached as usual


def test_an_account_change_landing_during_a_read_is_what_the_next_caller_sees(env):
    _store(selected=("333",))
    reads = _hook_first_read(env, _choose_444)
    mc.active_allowed_accounts(HOSTING_IDS)  # this caller read the row before the new selection was saved
    assert len(reads) == 1

    # Before the fix the old selection stayed the allowlist for another 30 s.
    assert mc.active_allowed_accounts(HOSTING_IDS) == ("444",)
    assert mc.active_token() == STORED_TOKEN and mc.allowlist_required() is True
    assert len(reads) == 2


def test_a_read_failing_while_the_selection_changes_does_not_pin_the_cleared_cache(env):
    _store(selected=("333",))
    assert mc.active_allowed_accounts(HOSTING_IDS) == ("333",)  # cached
    _expire_ttl()
    reads = _hook_first_read(env, _choose_444, fail=True)
    mc.active_allowed_accounts(HOSTING_IDS)  # the database failed this read while the change landed
    assert len(reads) == 1

    # Before the fix the failure pinned the cleared cache ("no connection") for the 5 s retry delay: the
    # hosting key and the hosting account list were used although the connection was still there.
    assert mc.active_allowed_accounts(HOSTING_IDS) == ("444",)
    assert mc.token_source() == "connection" and mc.active_token() == STORED_TOKEN
    assert len(reads) == 2


def test_a_failed_read_with_no_change_meanwhile_still_keeps_the_last_known_key(env):
    # Unchanged behaviour: with no invalidate() meanwhile a failed read keeps what was known and waits
    # the retry delay before reading again (no read on every call while the database is down).
    _store(selected=("333",))
    assert mc.active_token() == STORED_TOKEN
    _expire_ttl()
    reads = _hook_first_read(env, lambda: None, fail=True)
    assert mc.active_token() == STORED_TOKEN
    assert mc.active_allowed_accounts(HOSTING_IDS) == ("333",) and mc.allowlist_required() is True
    assert len(reads) == 1
