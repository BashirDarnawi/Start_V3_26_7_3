"""Bug hunt b13: privacy anonymisation must stamp every scrubbed record newer than any copy a device holds.

``_privacy_anonymize_deleted_user_atomic`` read its clock once, before it waited for its locks and ran
its scans (the users row, the audit_logs rewrite, the scan of the person's records), and wrote that
early reading onto the records it scrubbed: the createdByName scrub as a bare ``last_modified = now``,
the editedBy / metaImportCompletedByName scrub (operations.scrub_actor_name_stamps_conn) as
``max(now, last_modified + 1)``. A device takes a delta copy only when it is newer than the one it holds
(10-live-sync.js ``_shouldApplyDeltaRecord``) and a poll re-scans only 15 s behind its cursor, so:

* a colleague's edit that committed while the anonymisation waited ended up newer than the scrubbed
  copy: devices that had synced the edit kept the erased name, and their next save got a 409;
* every scrubbed record carried the clock from before the wait, however long the wait and the scans
  took, so a device whose cursor moved on meanwhile could miss the scrub until a full reload;
* a record stamped ahead of this server's clock (saved by an app server whose clock runs ahead) went
  back in time, and the stored data copy of ``_lastModified`` kept the old version.

Every test makes its own users (unique names and e-mails per run) and removes its records afterwards.
"""

import os
import secrets
import sys
import threading
import time
from contextlib import contextmanager
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from sqlalchemy import text

import server.main as main
from server.db import db_conn, get_engine, init_db, json_dumps, json_loads, now_ms
from server.main import _privacy_anonymize_deleted_user_atomic, patch_entity, upsert_entity

TAG = secrets.token_hex(4)
_counter = [0]
_rows: list[tuple[str, str]] = []  # (entity type, id) this module wrote


def _next() -> int:
    _counter[0] += 1
    return _counter[0]


@pytest.fixture(scope="module", autouse=True)
def _database():
    init_db()
    yield
    with db_conn() as conn:
        for entity_type, entity_id in _rows:
            conn.execute(text("DELETE FROM entities WHERE type=:t AND id=:i"), {"t": entity_type, "i": entity_id})
            conn.execute(text("DELETE FROM audit_logs WHERE resource_id=:i"), {"i": entity_id})


def _user(label: str) -> tuple[str, str]:
    """A fresh Employee account; returns (id, name). Names are unique: the editedBy scrub matches by name."""
    number = _next()
    user_id, name = f"lm_{label}_{TAG}_{number}", f"{label.title()} {TAG} {number}"
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                "VALUES (:id,:name,:email,'Employee','{}','hash','salt','pbkdf2_sha256',1,false,:now,NULL,:now)"
            ),
            {"id": user_id, "name": name, "email": f"{user_id}@tests.albayanhub.com", "now": stamp},
        )
    return user_id, name


def _soft_delete(user_id: str) -> None:
    """The normal user-management delete, which privacy anonymisation requires first."""
    with db_conn() as conn:
        conn.execute(text("UPDATE users SET deleted=true, last_modified=:now WHERE id=:id"), {"id": user_id, "now": now_ms()})


def _create(entity_type: str, data: dict, creator: str) -> dict:
    """A record saved through upsert_entity, which stamps the creator's createdByName."""
    entity = upsert_entity(entity_type, f"{entity_type[:4]}_lm_{TAG}_{_next()}", data, creator)
    _rows.append((entity_type, str(entity["id"])))
    return entity


def _insert(entity_type: str, data: dict, *, created_by: str | None, last_modified: int | None = None) -> str:
    entity_id = f"{entity_type[:4]}_lm_{TAG}_{_next()}"
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                "VALUES (:type,:id,:data,false,:created,:by,:modified)"
            ),
            {
                "type": entity_type, "id": entity_id, "data": json_dumps({"id": entity_id, **data}),
                "created": stamp, "by": created_by, "modified": stamp if last_modified is None else last_modified,
            },
        )
    _rows.append((entity_type, entity_id))
    return entity_id


def _stored(entity_type: str, entity_id: str) -> dict:
    with db_conn() as conn:
        row = conn.execute(
            text("SELECT data_json, last_modified FROM entities WHERE type=:t AND id=:i"),
            {"t": entity_type, "i": entity_id},
        ).mappings().first()
    assert row is not None, (entity_type, entity_id)
    return {"data": json_loads(row["data_json"]) or {}, "last_modified": int(row["last_modified"])}


class _AnnouncingLock:
    """Stands in for main._SQLITE_FINANCIAL_LOCK: tells the test when the watched thread starts waiting."""

    def __init__(self, inner, waiting: threading.Event):
        self._inner, self._waiting = inner, waiting
        self.watched: threading.Thread | None = None

    def __enter__(self):
        if threading.current_thread() is self.watched:
            self._waiting.set()  # the anonymisation is past its clock read and now waits for the lock
        return self._inner.__enter__()

    def __exit__(self, *exc):
        return self._inner.__exit__(*exc)


@contextmanager
def _anonymisation_waiting_for_its_lock(monkeypatch, user_id: str):
    """Run the anonymisation in a thread while this thread holds the SQLite financial lock (a long
    financial save in progress; on PostgreSQL the same window is the wait for the row locks and the
    scans). The body runs while the anonymisation waits; it finishes once the body is done."""
    if get_engine().dialect.name != "sqlite":
        pytest.skip("holds the SQLite financial lock; the stamp-ahead test covers PostgreSQL's row-lock wait")
    real_lock = main._SQLITE_FINANCIAL_LOCK
    waiting = threading.Event()
    announcing = _AnnouncingLock(real_lock, waiting)
    monkeypatch.setattr(main, "_SQLITE_FINANCIAL_LOCK", announcing)
    failures: list[BaseException] = []

    def run() -> None:
        try:
            _privacy_anonymize_deleted_user_atomic(user_id)
        except BaseException as exc:  # reported on the test thread below
            failures.append(exc)

    worker = threading.Thread(target=run, daemon=True)
    announcing.watched = worker
    real_lock.acquire()
    try:
        worker.start()
        assert waiting.wait(10), "the anonymisation never reached its lock"
        yield
    finally:
        real_lock.release()
        worker.join(30)
    assert not worker.is_alive(), "the anonymisation did not finish"
    assert not failures, failures


def test_a_colleagues_edit_during_the_lock_wait_stays_older_than_the_scrubbed_copy(monkeypatch):
    """Before: an edit made during the lock wait outranked the scrubbed copy; devices kept the name and got a 409."""
    target, target_name = _user("former")
    colleague, _ = _user("colleague")
    ad = _create("ads", {"recordType": "ad", "amountUSD": 5}, target)
    page = _create("pages", {"name": f"Page {TAG}"}, target)
    assert ad["data"]["createdByName"] == target_name and page["data"]["createdByName"] == target_name
    _soft_delete(target)

    with _anonymisation_waiting_for_its_lock(monkeypatch, target):
        time.sleep(0.02)  # the colleague's saves land a moment after the anonymisation read its clock
        # A page save takes no financial lock; an ad save takes it after the long save (re-entrant here).
        edits = {
            "ads": patch_entity("ads", ad["id"], {"amountUSD": 6}, colleague),
            "pages": patch_entity("pages", page["id"], {"name": f"Renamed page {TAG}"}, colleague),
        }

    for entity_type, edited in edits.items():
        held = int(edited["lastModified"])  # what every device that synced the colleague's edit now holds
        stored = _stored(entity_type, str(edited["id"]))
        assert "createdByName" not in stored["data"], entity_type
        assert stored["data"].get("createdBy") == target, entity_type  # the linkage stays
        assert stored["last_modified"] > held, (
            f"{entity_type}: scrubbed copy {stored['last_modified']} is not newer than the edit devices hold ({held}); "
            "they keep the erased name and their next save gets a 409"
        )
    assert _stored("ads", ad["id"])["data"]["amountUSD"] == 6  # the colleague's edits are kept
    assert _stored("pages", page["id"])["data"]["name"] == f"Renamed page {TAG}"


def test_scrubbed_records_are_stamped_after_the_lock_wait_not_before_it(monkeypatch):
    """Before: scrubbed records carried the clock from before the lock wait, behind cursors that moved on meanwhile."""
    target, target_name = _user("former")
    creator, creator_name = _user("creator")
    own_ad = _insert(
        "ads", {"recordType": "ad", "createdBy": target, "createdByName": target_name}, created_by=target,
    )  # the createdByName scrub
    receipt = _insert("receipts", {
        "createdBy": creator, "createdByName": creator_name,
        "editHistory": [{"editedAt": "2026-11-01T10:00:00Z", "editedBy": target_name, "changes": []}],
    }, created_by=creator)  # the editedBy scrub (someone else's record)
    _soft_delete(target)

    with _anonymisation_waiting_for_its_lock(monkeypatch, target):
        time.sleep(0.25)  # the wait (on a production database: locks, the audit rewrite, the scans)
        released_at = now_ms()

    ad_row, receipt_row = _stored("ads", own_ad), _stored("receipts", receipt)
    assert "createdByName" not in ad_row["data"]
    assert receipt_row["data"]["editHistory"][0]["editedBy"] == "Deleted user"
    assert receipt_row["data"]["createdByName"] == creator_name  # someone else's stamp stays
    for label, row in (("createdByName scrub", ad_row), ("editedBy scrub", receipt_row)):
        assert row["last_modified"] >= released_at, (
            f"{label}: stamped {released_at - row['last_modified']} ms before the anonymisation even got its lock"
        )


def test_a_record_stamped_ahead_of_this_server_clock_still_moves_forward():
    """Before: a record stamped ahead of this server's clock went back in time; its stored _lastModified went stale."""
    target, target_name = _user("former")
    creator, creator_name = _user("creator")
    ahead = now_ms() + 60_000
    history = [{"editedAt": "2026-11-02T10:00:00Z", "editedBy": target_name, "changes": []}]
    rows = {
        "own ad": ("ads", _insert("ads", {
            "recordType": "ad", "createdBy": target, "createdByName": target_name, "_lastModified": ahead,
        }, created_by=target, last_modified=ahead)),
        "own receipt, also edited by the person (both scrubs)": ("receipts", _insert("receipts", {
            "createdBy": target, "createdByName": target_name, "editHistory": history, "_lastModified": ahead,
        }, created_by=target, last_modified=ahead)),
        "someone else's receipt (editedBy scrub)": ("receipts", _insert("receipts", {
            "createdBy": creator, "createdByName": creator_name, "editHistory": history, "_lastModified": ahead,
        }, created_by=creator, last_modified=ahead)),
        "imported legacy ad (creator only inside the data)": ("ads", _insert("ads", {
            "recordType": "ad", "createdBy": target, "createdByName": target_name,
        }, created_by=None, last_modified=ahead)),
    }
    _soft_delete(target)

    _privacy_anonymize_deleted_user_atomic(target)

    after = {label: _stored(*key) for label, key in rows.items()}
    for label, row in after.items():
        assert target_name not in json_dumps(row["data"]), label
        assert row["last_modified"] > ahead, f"{label}: stamp went back from {ahead} to {row['last_modified']}"
        if "_lastModified" in row["data"]:
            assert row["data"]["_lastModified"] == row["last_modified"], f"{label}: stored copy says another version"

    _privacy_anonymize_deleted_user_atomic(target)  # a second run rewrites nothing, so no stamp moves
    assert {label: _stored(*key) for label, key in rows.items()} == after
