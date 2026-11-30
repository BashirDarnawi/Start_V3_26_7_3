"""Bug hunt (group b19): the month close and the backups.

* server-core-29#1  re-closing a month first closed before the snapshot lived in its history entry
                    (round 9) rebuilt the record from scratch: the first close's figures, kept only at
                    the record's top level, were erased for good.
* server-core-29#2  the scheduled backup pass treated a busy lease (a manual dump still running, or
                    another worker's) as a failure: a red lastBackupError on the Control Center and a
                    critical "backup failed" alert while the backup was succeeding.
* server-core-29#3  the month close counted old-format ads (the old "customer" field, or no
                    paymentStatus: the legacy isPaid or the historical Paid default) as "need setup", a
                    blocker its Open ads button can never list; the same ads were paid sales in its totals.
* server-core-28#2  python -m server.ops_backup deleted the backup it had just made and verified when
                    removing an old backup failed (left its .sha256/.json behind), and a failed dump
                    left its .partial file on the backup volume for good.

Every test builds its own rows (unique e-mail per run, months no other module uses) and removes them.
"""

import base64
import json
import os
import secrets
import sqlite3
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

import server.main as main_module
from server import operations, ops_backup
from server.db import db_conn, init_db, json_dumps, now_ms
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id

TAG = secrets.token_hex(4)
PASSWORD = "BugHuntB19Password123!"
client = TestClient(main_module.app, headers={"Origin": "http://testserver"})
ADMIN_EMAIL = f"b19-admin-{TAG}@tests.albayanhub.com"


def _seed_user(email: str, role: str) -> str:
    pw = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
    uid = new_id("user")
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,password_algo,"
                 "password_iterations,deleted,created_at,created_by,last_modified) VALUES (:id,:name,:email,:role,:perms,"
                 ":hash,:salt,:algo,:iter,false,:now,NULL,:now)"),
            {"id": uid, "name": email.split("@")[0], "email": email, "role": role, "perms": json_dumps({}),
             "hash": pw.hash_hex, "salt": pw.salt_hex, "algo": pw.algo, "iter": pw.iterations, "now": now_ms()},
        )
    return uid


def _login(email: str) -> dict[str, str]:
    r = client.post("/api/auth/login", json={"email": email, "password": PASSWORD})
    assert r.status_code == 200, r.text
    cookies = {"albayan_session": r.cookies.get("albayan_session")}
    client.cookies.clear()
    return cookies


@pytest.fixture(scope="module")
def admin():
    init_db()
    admin_id = _seed_user(ADMIN_EMAIL, "Admin")
    return {"cookies": _login(ADMIN_EMAIL), "id": admin_id}


def _insert(entity_type: str, entity_id: str, data: dict) -> None:
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:type,:id,:data,false,:t,NULL,:t)"),
            {"type": entity_type, "id": entity_id, "data": json_dumps(data), "t": stamp},
        )


def _delete(*keys: tuple[str, str]) -> None:
    with db_conn() as conn:
        for entity_type, entity_id in keys:
            conn.execute(text("DELETE FROM entities WHERE type=:type AND id=:id"), {"type": entity_type, "id": entity_id})


# ---------------------------------------------------------------- month close history (server-core-29#1)

def _snapshot(period: str, receipt_volume: float, at: int) -> dict:
    return {
        "period": period,
        "generatedAt": at,
        "counts": {"receipts": 3, "paidReceipts": 3, "unpaidReceipts": 0, "ads": 2, "adsNeedingSetup": 0, "dollarPurchases": 1},
        "totals": {"receiptVolumeUSD": receipt_volume, "paidReceiptsUSD": receipt_volume, "companyCoveredUSD": 0.0,
                   "adSalesUSD": 345.67, "adSalesPendingUSD": 0.0, "adSpendUSD": 300.0, "metaSpendUSD": 300.0,
                   "dollarsPurchasedUSD": 0.0, "dollarPurchaseCostLYD": 0.0},
        "blockers": [],
    }


def _closes(period: str) -> list[dict]:
    record = operations._close_record(period)
    return [entry for entry in record["history"] if entry.get("action") == "closed"]


def _close_volumes(period: str) -> list:
    """The receipt volume each close of the month recorded in its own history entry (None: no snapshot)."""
    return [((entry.get("snapshot") or {}).get("totals") or {}).get("receiptVolumeUSD") for entry in _closes(period)]


def _close(admin, period: str):
    return client.post("/api/admin/operations/financial-periods/close",
                       json={"period": period, "forceReason": "closed again after the correction"}, cookies=admin["cookies"])


def _unlock(admin, period: str):
    return client.post(f"/api/admin/operations/financial-periods/{period}/unlock",
                       json={"reason": "correct a receipt typo after the close"}, cookies=admin["cookies"])


def test_reclosing_a_month_closed_by_the_original_code_keeps_its_first_snapshot(admin, monkeypatch):
    """Before: unlock + close kept only the new snapshot; the first close's 12,345.67 was nowhere in the record."""
    period = "2007-02"
    first_at = 1_757_000_000_000
    first = _snapshot(period, 12345.67, first_at)
    # The record the original month close (2750d01) wrote: the numbers only at the top level, the history entry without them.
    _insert("financialClosures", f"financial-close-{period}", {
        "id": f"financial-close-{period}", "period": period, "status": "closed", "closedAt": first_at, "closedBy": admin["id"],
        "forceReason": "", "snapshot": first, "history": [{"action": "closed", "at": first_at, "by": admin["id"], "reason": ""}],
    })
    monkeypatch.setattr(operations, "_period_snapshot", lambda p, conn=None: _snapshot(p, 222.22, now_ms()))
    try:
        assert _unlock(admin, period).status_code == 200
        closed = _close(admin, period)
        assert closed.status_code == 200, closed.text
        assert _close_volumes(period) == [12345.67, 222.22]  # was [None, 222.22]: the first close's figures were gone
        closes = _closes(period)
        assert closes[0]["snapshot"] == first and closes[0]["at"] == first_at and closes[0]["by"] == admin["id"]
        record = operations._close_record(period)
        assert record["status"] == "closed" and record["snapshot"]["totals"]["receiptVolumeUSD"] == 222.22  # the top level is the latest close
        assert closed.json()["history"] == record["history"]

        # A second correction neither duplicates nor moves it: every close keeps its own figures.
        assert _unlock(admin, period).status_code == 200
        assert _close(admin, period).status_code == 200
        assert _close_volumes(period) == [12345.67, 222.22, 222.22]
        assert _closes(period)[0]["snapshot"] == first
        assert [entry["action"] for entry in operations._close_record(period)["history"]] == ["closed", "unlocked", "closed", "unlocked", "closed"]
    finally:
        _delete(("financialClosures", f"financial-close-{period}"))


def test_a_month_unlocked_by_the_original_code_keeps_its_snapshot_when_closed_again(admin, monkeypatch):
    """Before: a month already unlocked (top-level snapshot only) lost those numbers at its next close."""
    period = "2007-03"
    first_at = 1_757_100_000_000
    first = _snapshot(period, 9876.5, first_at)
    _insert("financialClosures", f"financial-close-{period}", {
        "id": f"financial-close-{period}", "period": period, "status": "open", "closedAt": first_at, "closedBy": admin["id"],
        "forceReason": "", "snapshot": first, "unlockedAt": first_at + 1000, "unlockedBy": admin["id"], "unlockReason": "late receipt found",
        "history": [{"action": "closed", "at": first_at, "by": admin["id"], "reason": ""},
                    {"action": "unlocked", "at": first_at + 1000, "by": admin["id"], "reason": "late receipt found"}],
    })
    monkeypatch.setattr(operations, "_period_snapshot", lambda p, conn=None: _snapshot(p, 10_000.0, now_ms()))
    try:
        closed = _close(admin, period)
        assert closed.status_code == 200, closed.text
        assert _close_volumes(period) == [9876.5, 10_000.0]  # was [None, 10000.0]
        assert _closes(period)[0]["snapshot"] == first
    finally:
        _delete(("financialClosures", f"financial-close-{period}"))


def test_reclosing_a_current_format_month_never_rewrites_an_earlier_snapshot(admin, monkeypatch):
    """Guard: a record whose closes already carry their own snapshots is not touched by the carry-over."""
    period = "2007-04"
    numbers = iter([101.0, 202.0, 303.0])
    monkeypatch.setattr(operations, "_period_snapshot", lambda p, conn=None: _snapshot(p, next(numbers), now_ms()))
    try:
        assert _close(admin, period).status_code == 200
        for _ in range(2):
            assert _unlock(admin, period).status_code == 200
            assert _close(admin, period).status_code == 200
        assert _close_volumes(period) == [101.0, 202.0, 303.0]
        assert operations._close_record(period)["snapshot"]["totals"]["receiptVolumeUSD"] == 303.0
    finally:
        _delete(("financialClosures", f"financial-close-{period}"))


# ---------------------------------------------------------------- scheduled backup busy (server-core-29#2)

class _OnePass:
    """Stands in for operations._worker_stop: the settle wait returns at once and the loop runs one pass."""

    def __init__(self):
        self.passes = 1

    def wait(self, seconds):
        if seconds >= 300:  # the loop's own pause
            self.passes -= 1
        return False

    def is_set(self):
        return self.passes <= 0


def _one_worker_pass(monkeypatch) -> list[str]:
    sent: list[str] = []
    monkeypatch.setattr(operations, "_worker_stop", _OnePass())
    monkeypatch.setattr(operations, "get_metrics", lambda: {})
    monkeypatch.setattr(operations, "_watch_studio_jobs", lambda: None)
    monkeypatch.setattr(operations, "_seed_last_backup_from_disk", lambda: None)
    monkeypatch.setattr(operations, "_send_alert", lambda kind, *args, **kwargs: sent.append(kind) or True)
    operations._backup_worker()
    return sent


@pytest.fixture
def due_backup(tmp_path, monkeypatch):
    pytest.importorskip("cryptography")
    monkeypatch.setenv("ALBAYAN_BACKUP_ENABLED", "true")
    monkeypatch.setenv("ALBAYAN_BACKUP_KEY", base64.urlsafe_b64encode(b"b" * 32).decode("ascii"))
    monkeypatch.setenv("ALBAYAN_BACKUP_DIR", str(tmp_path))
    monkeypatch.setenv("ALBAYAN_BACKUP_INTERVAL_HOURS", "24")
    for name in ("ALBAYAN_BACKUP_S3_BUCKET", "ALBAYAN_BACKUP_S3_ACCESS_KEY", "ALBAYAN_BACKUP_S3_SECRET_KEY", "ALBAYAN_ALERT_WEBHOOK_URL"):
        monkeypatch.delenv(name, raising=False)
    # The daily backup is due: the last one was 25 hours ago.
    monkeypatch.setattr(operations, "_status", dict(operations._status, lastBackupAt=now_ms() - 25 * 3600 * 1000, lastBackupError="",
                                                    backupFailureCount=0, nextBackupAttemptAt=None))
    return tmp_path


def test_a_scheduled_backup_that_meets_a_running_manual_dump_is_busy_not_failed(monkeypatch, due_backup):
    """Before: lastBackupError showed "A backup is already running..." in red and a critical backup_failed alert was sent."""
    dumps = []
    monkeypatch.setattr(operations, "_dump_database", lambda target: dumps.append(target))
    assert operations._backup_process_lock.acquire(blocking=False)  # an Admin's "Create encrypted backup now" is still dumping
    try:
        sent = _one_worker_pass(monkeypatch)
    finally:
        operations._backup_process_lock.release()
    assert dumps == []  # the busy lease was really met: no second dump started
    assert operations._status["lastBackupError"] == ""
    assert "backup_failed" not in sent, sent
    assert operations._status["backupFailureCount"] == 0 and not operations._status["nextBackupAttemptAt"]
    assert operations._public_status()["backup"]["lastBackupError"] == ""  # what the Control Center's backup card reads


def test_another_workers_backup_lease_is_busy_for_the_schedule_and_a_real_failure_still_alerts(monkeypatch, due_backup):
    """Before: another worker holding the database lease raised the same false alert every pass."""
    def busy():
        raise operations.BackupAlreadyRunning("A backup is already running on another application worker")

    monkeypatch.setattr(operations, "create_encrypted_backup", busy)
    sent = _one_worker_pass(monkeypatch)
    assert operations._status["lastBackupError"] == "" and "backup_failed" not in sent, sent
    assert operations._status["backupFailureCount"] == 0 and not operations._status["nextBackupAttemptAt"]

    def full_disk():
        raise RuntimeError("No space left on device")

    monkeypatch.setattr(operations, "create_encrypted_backup", full_disk)
    sent = _one_worker_pass(monkeypatch)
    assert "No space left" in operations._status["lastBackupError"] and sent.count("backup_failed") == 1
    assert operations._status["backupFailureCount"] == 1 and operations._status["nextBackupAttemptAt"]


# ---------------------------------------------------------------- old-format ads at month close (server-core-29#3)

def _snapshot_with_ads(monkeypatch, ads):
    rows = {"receipts": [], "ads": [dict(ad) for ad in ads], "dollarPurchases": []}
    monkeypatch.setattr(operations, "_entity_rows", lambda collection, conn=None: [dict(r) for r in rows.get(collection, [])])
    return operations._period_snapshot("2026-09")


def test_old_format_ads_are_not_counted_as_needing_setup_at_month_close(monkeypatch):
    """Before: these ads were paid sales in adSalesUSD and also an ads_need_setup blocker the Open ads list could not show."""
    finished = {"startDate": "2026-09-02", "status": "Completed"}
    ads = [
        # The project's own legacy shape (scripts/test-legacy-data.js): the old "customer" field, no paymentStatus.
        {**finished, "id": "legacy_customer", "customer": "c1", "page": "p1", "amountUSD": 12.34, "spentUSD": 12.34},
        # Saved before paymentStatus existed: the legacy isPaid alone, either way.
        {**finished, "id": "legacy_paid", "customerId": "c1", "amountUSD": 100, "isPaid": True, "spentUSD": 100},
        {**finished, "id": "legacy_unpaid", "customerId": "c1", "amountUSD": 40, "isPaid": False, "spentUSD": 40},
    ]
    snapshot = _snapshot_with_ads(monkeypatch, ads)
    assert snapshot["counts"]["adsNeedingSetup"] == 0
    assert snapshot["blockers"] == [], snapshot["blockers"]
    # The money is read exactly as before: the historical Paid default and the legacy isPaid.
    assert snapshot["totals"]["adSalesUSD"] == 112.34 and snapshot["totals"]["adSalesPendingUSD"] == 40


def test_ads_that_really_need_setup_still_block_the_month_close(monkeypatch):
    """Guard: an unfinished Meta import, an ad with no customer and one with no selling amount still hold the close back."""
    finished = {"startDate": "2026-09-02", "status": "Completed", "spentUSD": 5}
    ads = [
        {**finished, "id": "meta_draft", "paymentStatus": "pending_setup", "metaImportState": "needs_completion", "amountUSD": 0, "metaAdId": "955"},
        {**finished, "id": "meta_payment_unset", "customerId": "c1", "amountUSD": 50, "paymentStatus": "pending_setup", "metaAdId": "956"},
        {**finished, "id": "meta_needs_completion", "customerId": "c1", "amountUSD": 50, "paymentStatus": "paid", "metaImportState": "needs_completion"},
        {**finished, "id": "no_customer", "amountUSD": 30, "paymentStatus": "paid"},
        {**finished, "id": "no_amount", "customerId": "c1", "amountUSD": 0, "paymentStatus": "paid"},
        {**finished, "id": "set_up", "customerId": "c1", "amountUSD": 20, "paymentStatus": "paid"},
    ]
    snapshot = _snapshot_with_ads(monkeypatch, ads)
    assert snapshot["counts"]["adsNeedingSetup"] == 5
    assert snapshot["blockers"] == [{"code": "ads_need_setup", "count": 5, "message": "Ads still need customer, amount, or payment setup"}]


# ---------------------------------------------------------------- python -m server.ops_backup (server-core-28#2)

OLD = time.time() - 400 * 86400  # well past a 30-day retention


@pytest.fixture
def sqlite_source(tmp_path, monkeypatch):
    source = tmp_path / "source.db"
    with sqlite3.connect(source) as conn:
        conn.execute("CREATE TABLE receipts (id TEXT PRIMARY KEY, amount INTEGER NOT NULL)")
        conn.execute("INSERT INTO receipts VALUES ('r1', 950)")
    monkeypatch.setattr(ops_backup, "get_database_url", lambda: f"sqlite:///{source}")
    out = tmp_path / "backups"
    out.mkdir()
    return out


def _old_backup(out: Path, name: str = "albayan-20200101T000000Z.sqlite3") -> Path:
    old = out / name
    with sqlite3.connect(old) as conn:
        conn.execute("CREATE TABLE t (x INTEGER)")
    for path in (old, old.with_suffix(old.suffix + ".sha256"), old.with_suffix(old.suffix + ".json")):
        if not path.exists():
            path.write_text("old\n", encoding="ascii")
        os.utime(path, (OLD, OLD))
    return old


def _new_backups(out: Path, old: Path | None = None) -> list[Path]:
    return [path for path in out.glob("albayan-*.sqlite3") if old is None or path.name != old.name]


def _refuse_unlink(monkeypatch, name: str) -> None:
    real_unlink = Path.unlink

    def unlink(self, missing_ok=False):
        if self.name == name:  # stands in for a sticky shared folder, an immutable flag or WORM storage
            raise PermissionError(1, "Operation not permitted", str(self))
        return real_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", unlink)


def test_an_old_backup_that_cannot_be_removed_never_costs_the_new_backup(sqlite_source, monkeypatch):
    """Before: the PermissionError from pruning deleted the new, verified backup and left its .sha256/.json orphaned."""
    out = sqlite_source
    old = _old_backup(out)
    stale = _old_backup(out, "albayan-20200102T000000Z.sqlite3")  # another expired backup this run can remove
    _refuse_unlink(monkeypatch, old.name)
    result = ops_backup.create_backup(out, retention_days=30)
    new = Path(result["path"])
    assert result["ok"] is True and new.is_file() and new != old
    assert ops_backup.verify_backup(new)["ok"] is True
    assert new.with_suffix(".sqlite3.sha256").read_text(encoding="ascii").split()[0] == result["sha256"]
    assert json.loads(new.with_suffix(".sqlite3.json").read_text(encoding="utf-8"))["sha256"] == result["sha256"]
    assert result["pruned"] == [stale.name] and not stale.exists()  # the rest of the housekeeping still ran
    assert not stale.with_suffix(".sqlite3.sha256").exists() and not stale.with_suffix(".sqlite3.json").exists()
    assert len(result["prune_errors"]) == 1 and old.name in result["prune_errors"][0]
    assert old.exists() and old.with_suffix(".sqlite3.sha256").exists()  # its checksum still describes it


def test_an_old_backup_another_run_already_removed_is_skipped(sqlite_source, monkeypatch):
    """Before: the FileNotFoundError from the vanished file deleted the new, verified backup."""
    out = sqlite_source
    old = _old_backup(out)
    real_glob = Path.glob

    def racing_glob(self, pattern, *args, **kwargs):
        found = list(real_glob(self, pattern, *args, **kwargs))
        if old.exists() and any(path.name == old.name for path in found):
            old.unlink()  # another nightly run pruned it between this run's listing and its stat()
        return found

    monkeypatch.setattr(Path, "glob", racing_glob)
    result = ops_backup.create_backup(out, retention_days=30)
    assert Path(result["path"]).is_file() and result["ok"] is True
    assert result["pruned"] == [] and "prune_errors" not in result


def test_an_enormous_retention_keeps_every_backup_and_the_new_one(sqlite_source):
    """Before: --retention-days 1000000 raised OverflowError after the dump, and the new backup was deleted."""
    out = sqlite_source
    old = _old_backup(out)
    result = ops_backup.create_backup(out, retention_days=1_000_000)
    assert Path(result["path"]).is_file() and result["pruned"] == [] and "prune_errors" not in result
    assert old.exists()  # nothing is older than a retention longer than the calendar


def test_old_partial_dumps_left_by_failed_runs_are_pruned_with_the_old_backups(sqlite_source):
    """Before: an albayan-*.partial file was never matched by the pruning and piled up on the backup volume."""
    out = sqlite_source
    leftover = out / "albayan-20200101T000000Z.dump.partial"
    leftover.write_bytes(b"half a pg_dump")
    os.utime(leftover, (OLD, OLD))
    result = ops_backup.create_backup(out, retention_days=30)
    assert leftover.name in result["pruned"] and not leftover.exists()
    assert Path(result["path"]).is_file()


def test_a_failed_dump_leaves_no_partial_file_behind(tmp_path, monkeypatch):
    """Before: a pg_dump that failed half-way left albayan-<stamp>.dump.partial behind on every failing run."""
    out = tmp_path / "backups"
    monkeypatch.setattr(ops_backup, "get_database_url", lambda: "postgresql+psycopg://albayan:secret@127.0.0.1:5432/albayan")

    def failing_pg_dump(command, env=None):
        target = Path(command[command.index("--file") + 1])
        target.write_bytes(b"PGDMP half written")  # pg_dump had started writing
        raise RuntimeError("pg_dump: error: connection to server was lost")

    monkeypatch.setattr(ops_backup, "_run", failing_pg_dump)
    for _ in range(2):
        with pytest.raises(RuntimeError, match="connection to server was lost"):
            ops_backup.create_backup(out, retention_days=30)
    assert sorted(path.name for path in out.iterdir()) == []


def test_a_failed_checksum_write_leaves_no_file_describing_a_deleted_backup(sqlite_source, monkeypatch):
    """Before: the backup was discarded but its .sha256 stayed behind, describing a file that no longer existed."""
    out = sqlite_source
    real_write_text = Path.write_text

    def write_text(self, data, *args, **kwargs):
        if self.name.endswith(".sqlite3.json"):
            raise OSError(28, "No space left on device")
        return real_write_text(self, data, *args, **kwargs)

    monkeypatch.setattr(Path, "write_text", write_text)
    with pytest.raises(OSError, match="No space left"):
        ops_backup.create_backup(out, retention_days=30)
    assert sorted(path.name for path in out.iterdir()) == []


def test_the_backup_command_saves_the_backup_and_exits_non_zero_when_pruning_failed(sqlite_source, monkeypatch, capsys):
    """Before: the command crashed with the PermissionError and the night's backup was gone."""
    out = sqlite_source
    old = _old_backup(out)
    _refuse_unlink(monkeypatch, old.name)
    monkeypatch.setattr(sys, "argv", ["ops_backup", "backup", "--output-dir", str(out), "--retention-days", "30"])
    assert ops_backup.main() == 1  # the nightly scheduler still reports the file it could not remove
    captured = capsys.readouterr()
    printed = json.loads(captured.out)
    assert printed["ok"] is True and Path(printed["path"]).is_file() and old.name in printed["prune_errors"][0]
    assert "could not be removed" in captured.err
    assert len(_new_backups(out, old)) == 1

    # A clean run still exits 0.
    monkeypatch.undo()
    monkeypatch.setattr(ops_backup, "get_database_url", lambda: f"sqlite:///{out.parent / 'source.db'}")
    monkeypatch.setattr(sys, "argv", ["ops_backup", "backup", "--output-dir", str(out / "clean"), "--retention-days", "30"])
    assert ops_backup.main() == 0
    assert "prune_errors" not in json.loads(capsys.readouterr().out)
