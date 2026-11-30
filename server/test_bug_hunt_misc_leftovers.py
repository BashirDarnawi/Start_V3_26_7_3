"""Bug hunt u9 (misc leftovers #1): restore-encrypted-backup.py and an output that is a symlink loop.

On Python 3.10-3.12 (the production image and CI run 3.12) Path.resolve() raises RuntimeError("Symlink loop
from ...") for a self-referencing symlink instead of OSError. same_file() caught only OSError and runs before the
"Output cannot be a symbolic link" refusal, so such an output ended in a traceback instead of that refusal.
Python 3.13 no longer raises there, so the 3.12 behaviour is reproduced by wrapping Path.resolve.
"""

import errno
import importlib.util
import os
import pathlib
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
RESTORE = ROOT / "scripts" / "restore-encrypted-backup.py"

pytestmark = pytest.mark.skipif(not hasattr(os, "symlink") or os.name == "nt", reason="needs POSIX symlinks")


def _restore_module():
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    spec = importlib.util.spec_from_file_location("restore_encrypted_backup_loop_under_test", RESTORE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def python312_resolve(monkeypatch):
    """Path.resolve() as Python 3.10-3.12 run it: a symlink loop raises RuntimeError."""
    original = pathlib.Path.resolve

    def resolve(self, strict=False):
        try:
            os.stat(self)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise RuntimeError(f"Symlink loop from {str(self)!r}") from exc
        return original(self, strict=strict)

    monkeypatch.setattr(pathlib.Path, "resolve", resolve)


def _loop(folder: Path) -> Path:
    loop = folder / "loop.dump"
    loop.symlink_to(loop.name)  # points at itself
    return loop


def test_same_file_is_false_for_a_symlink_loop(tmp_path, python312_resolve):
    module = _restore_module()
    source = tmp_path / "albayan.backup.aesgcm"
    source.write_bytes(b"encrypted")
    assert module.same_file(source, _loop(tmp_path)) is False


def test_restore_refuses_a_looping_output_cleanly(tmp_path, monkeypatch, capsys, python312_resolve):
    module = _restore_module()
    source = tmp_path / "albayan.backup.aesgcm"
    source.write_bytes(b"encrypted")
    loop = _loop(tmp_path)
    monkeypatch.setattr(sys, "argv", ["restore-encrypted-backup.py", str(source), str(loop), "--force"])
    with pytest.raises(SystemExit) as exit_info:
        module.main()
    assert exit_info.value.code == 2
    assert "Output cannot be a symbolic link" in capsys.readouterr().err
    assert loop.is_symlink() and source.read_bytes() == b"encrypted"
