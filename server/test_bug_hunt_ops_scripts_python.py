"""Bug hunt: the operator scripts' own safety checks (restore-encrypted-backup.py, studio_collision_repair.py).

Each script runs as the operator would run it (a subprocess with its own environment and folder), so
nothing here touches the shared test database.
"""

import base64
import importlib.util
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest

from server.operations import _encrypt_backup

ROOT = Path(__file__).resolve().parent.parent
RESTORE = ROOT / "scripts" / "restore-encrypted-backup.py"
REPAIR = ROOT / "scripts" / "studio_collision_repair.py"
KEY = bytes(range(32))
PLAINTEXT = b"PGDMP fake dump " * 64


def _clean_env(**extra) -> dict:
    env = {key: value for key, value in os.environ.items() if not key.startswith(("ALBAYAN_", "DATABASE_URL", "PG"))}
    env.update({"PYTHONIOENCODING": "utf-8", "ALBAYAN_META_BACKGROUND_SYNC": "false"}, **extra)
    return env


def _restore(*args, cwd: Path, **env):
    env = _clean_env(ALBAYAN_BACKUP_KEY=base64.urlsafe_b64encode(KEY).decode(), **env)
    return subprocess.run([sys.executable, str(RESTORE), *[str(arg) for arg in args]], cwd=cwd, env=env,
                          capture_output=True, text=True, encoding="utf-8", timeout=120)


def _backup(folder: Path) -> Path:
    plain = folder / "plain.dump"
    plain.write_bytes(PLAINTEXT)
    encrypted = folder / "albayan.backup.aesgcm"
    _encrypt_backup(plain, encrypted, KEY)
    plain.unlink()
    return encrypted


def _restore_module():
    spec = importlib.util.spec_from_file_location("restore_encrypted_backup_under_test", RESTORE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.skipif(not hasattr(os, "symlink") or os.name == "nt", reason="needs POSIX directory symlinks")
def test_restore_refuses_the_input_reached_through_a_symlinked_folder(tmp_path):
    """Before: /tmp/x/in.aesgcm as output (/tmp -> private/tmp) passed the same-file check and --force overwrote the encrypted input with plaintext."""
    real = tmp_path / "real"
    real.mkdir()
    encrypted = _backup(real)
    before = encrypted.read_bytes()
    (tmp_path / "link").symlink_to(real, target_is_directory=True)
    result = _restore(encrypted, tmp_path / "link" / encrypted.name, "--force", cwd=tmp_path)
    assert result.returncode == 2 and "Input and output must be different files" in result.stderr
    assert encrypted.read_bytes() == before


@pytest.mark.skipif(not hasattr(os, "link"), reason="needs hard links")
def test_restore_refuses_a_hard_link_to_the_input(tmp_path):
    """Before: a second name for the same file (hard link, or a case-only spelling on macOS) passed the check; --force clobbered the input."""
    encrypted = _backup(tmp_path)
    before = encrypted.read_bytes()
    alias = tmp_path / "alias.aesgcm"
    os.link(encrypted, alias)
    result = _restore(encrypted, alias, "--force", cwd=tmp_path)
    assert result.returncode == 2 and "Input and output must be different files" in result.stderr
    assert encrypted.read_bytes() == before


def test_restore_still_writes_a_separate_file_and_force_replaces_another_output(tmp_path):
    """The checks must not block the normal use: a new output, and --force over an unrelated existing one."""
    encrypted = _backup(tmp_path)
    fresh = _restore(encrypted, tmp_path / "out" / "restored.dump", cwd=tmp_path)
    assert fresh.returncode == 0, fresh.stderr
    assert (tmp_path / "out" / "restored.dump").read_bytes() == PLAINTEXT
    other = tmp_path / "other.dump"
    other.write_bytes(b"old")
    replaced = _restore(encrypted, other, "--force", cwd=tmp_path)
    assert replaced.returncode == 0, replaced.stderr
    assert other.read_bytes() == PLAINTEXT


def test_restore_refuses_the_live_sqlite_file_named_by_a_relative_url(tmp_path):
    """Before: DATABASE_URL=sqlite:///live.db was checked as /live.db, so --force replaced ./live.db and said the live database was not changed."""
    encrypted = _backup(tmp_path)
    live = tmp_path / "live.db"
    live.write_bytes(b"SQLite format 3\x00 live")
    result = _restore(encrypted, "live.db", "--force", cwd=tmp_path, DATABASE_URL="sqlite+pysqlite:///live.db")
    assert result.returncode == 2 and "Output cannot be the configured live database" in result.stderr
    assert live.read_bytes() == b"SQLite format 3\x00 live"


def test_restore_refuses_the_live_sqlite_file_named_by_albayan_database_url(tmp_path):
    """Before: ALBAYAN_DATABASE_URL (the server's DATABASE_URL alias) was ignored by the live-database check."""
    encrypted = _backup(tmp_path)
    live = tmp_path / "live.db"
    live.write_bytes(b"live")
    result = _restore(encrypted, live, "--force", cwd=tmp_path, ALBAYAN_DATABASE_URL=f"sqlite+pysqlite:///{live.as_posix()}")
    assert result.returncode == 2 and "Output cannot be the configured live database" in result.stderr
    assert live.read_bytes() == b"live"


def test_live_database_paths_follow_the_server(monkeypatch, tmp_path):
    """Before: no settings gave an empty set, though the server then opens server/data/albayan.db."""
    module = _restore_module()
    for name in ("DATABASE_URL", "ALBAYAN_DATABASE_URL", "ALBAYAN_DB_PATH"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.chdir(tmp_path)
    default = (ROOT / "server" / "data" / "albayan.db").resolve()
    assert default in module.live_database_paths()
    monkeypatch.setenv("DATABASE_URL", "sqlite:///relative.db")
    assert (tmp_path / "relative.db").resolve() in module.live_database_paths()
    monkeypatch.setenv("DATABASE_URL", "sqlite+pysqlite:///:memory:")
    assert module.live_database_paths() == set()  # an in-memory database has no file to protect
    monkeypatch.setenv("DATABASE_URL", "postgresql+psycopg://u:pw@db:5432/albayan")
    assert module.live_database_paths() == set()


@pytest.fixture
def outside_home():
    """A home folder outside the repository (npm run test:backend puts pytest's --basetemp inside it)."""
    with tempfile.TemporaryDirectory(prefix="albayan-ops-home-") as folder:
        home = Path(folder).resolve()
        assert home != ROOT and ROOT not in home.parents
        yield home


@pytest.mark.parametrize("url", [
    "postgresql+psycopg://albayan:pw@127.0.0.1:1",
    "postgresql+psycopg://albayan:pw@127.0.0.1:1/",
    "postgresql+psycopg://albayan:pw@127.0.0.1:1/?dbname=prod",
])
def test_collision_repair_refuses_to_change_data_when_the_url_names_no_database(url, tmp_path, outside_home):
    """Before: an empty database name matched the empty --confirm-database default, so --apply/--reverse ran unconfirmed."""
    choices = tmp_path / "choices.json"
    choices.write_text('{"signedBy": "Owner", "signedAt": "2026-10-01", "choices": []}', encoding="utf-8")
    reversal = tmp_path / "reversal.json"
    reversal.write_text("{}", encoding="utf-8")
    reversal_dir = outside_home / "repairs"
    env = _clean_env(DATABASE_URL=url, HOME=str(outside_home), USERPROFILE=str(outside_home))
    for args in (["--choices", str(choices), "--apply", "--reversal-dir", str(reversal_dir)],
                 ["--reverse", str(reversal)]):
        result = subprocess.run([sys.executable, str(REPAIR), *args], cwd=tmp_path, env=env,
                                capture_output=True, text=True, encoding="utf-8", timeout=120)
        assert result.returncode == 2, result.stderr
        assert "names no database" in result.stderr and "nothing was done" in result.stderr
        assert "Traceback" not in result.stderr
    assert not reversal_dir.exists()
