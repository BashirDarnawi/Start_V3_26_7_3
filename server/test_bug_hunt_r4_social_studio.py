"""Bug hunt round 4: Social Studio (server/systems/ads_studio/social_studio.py).

* A reply claim left stuck (``processing`` true, the process killed mid-reply) on a comment that
  passed Meta's 7-day window was matched by no query of ``_retry_pending_replies``: the stuck sweep
  asked for a comment younger than 7 days and the "expired" query for a non-empty ``retryAfter``.
  The row stayed claimed for good: the log showed "Sending" forever and the person counted as
  answered for that once-per-person rule although nothing was sent. The sweep now finishes such a
  row ("Reply window expired"), keeping a send that began (``inFlight``) as never-resent.

Rows are written straight to the table; nothing reaches Meta.
Run: python -m pytest server/test_bug_hunt_r4_social_studio.py -q
"""

import os
import secrets
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from sqlalchemy import text

import server.main  # noqa: F401  (wires the Social Studio context)
import server.systems.ads_studio.social_studio as studio
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.systems.ads_studio import studio_alerts_meta

UTC = timezone.utc
TAG = secrets.token_hex(4)
OWNER = f"user_r4_social_{TAG}"
PAGE = f"spg_r4_{TAG}"


def _iso(moment):
    return studio._iso_at(moment)


def _insert(row_id, **data):
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities(type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES ('socialReplyLog',:id,:data,false,:t,:owner,:t)"),
            {"id": row_id, "data": json_dumps({"id": row_id, "ownerId": OWNER, "pageId": PAGE, **data}),
             "t": stamp, "owner": OWNER},
        )


def _row(row_id):
    with db_conn() as conn:
        raw = conn.execute(text("SELECT data_json FROM entities WHERE type='socialReplyLog' AND id=:id"),
                           {"id": row_id}).scalar()
    return json_loads(raw)


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    init_db()
    monkeypatch.setattr(studio_alerts_meta, "recheck_connection", lambda *a, **k: False)
    yield
    with db_conn() as conn:
        conn.execute(text("DELETE FROM entities WHERE type='socialReplyLog' AND created_by=:owner"), {"owner": OWNER})


def test_a_stuck_claim_on_a_comment_past_seven_days_is_released():
    now = datetime.now(UTC)
    old = _iso(now - timedelta(days=7, minutes=5))  # the comment left the 7-day window while the claim was stuck
    claimed = _iso(now - timedelta(minutes=20))
    nothing, began = f"srl_r4_{TAG}_n", f"srl_r4_{TAG}_b"
    _insert(nothing, fromId="901001", ruleId="rule_n", actions=[], processing=True, at=claimed, commentAt=old)
    _insert(began, fromId="901002", ruleId="rule_b", actions=[], processing=True, inFlight=["dm"], at=claimed, commentAt=old)
    assert studio.reply_log_outcome(_row(nothing)) == "sending"

    studio._retry_pending_replies(now, limit=500)

    row = _row(nothing)  # before the fix: still processing, "sending" forever, the person "answered"
    assert row["processing"] is False and not row.get("retryAfter")
    assert "expired" in row["error"]
    assert studio.reply_log_outcome(row) == "failed"
    assert studio._person_replied_rule_ids(OWNER, PAGE, "901001") == set()

    row = _row(began)  # a send that began may have landed: closed, never resent, still an answer
    assert row["processing"] is False and not row.get("retryAfter") and row["skipActions"] == ["dm"]
    assert studio.reply_log_outcome(row) != "sending"
    assert studio._person_replied_rule_ids(OWNER, PAGE, "901002") == {"rule_b"}


def test_a_stuck_claim_inside_the_window_is_still_re_armed():
    now = datetime.now(UTC)
    row_id = f"srl_r4_{TAG}_y"
    _insert(row_id, fromId="901003", ruleId="rule_y", actions=[], processing=True,
            at=_iso(now - timedelta(minutes=20)), commentAt=_iso(now - timedelta(days=2)))

    studio._retry_pending_replies(now, limit=500)

    row = _row(row_id)
    assert row["processing"] is False and row["error"] == "interrupted" and row["retryAfter"]


def test_a_stuck_parked_claim_past_seven_days_is_finished_as_missed():
    now = datetime.now(UTC)
    row_id = f"srl_r4_{TAG}_p"  # parked for the Meta outage, claimed by a retry, then the process was killed
    _insert(row_id, fromId="901004", ruleId="rule_p", actions=[], processing=True,
            parkedReason=studio.PARKED_REASON, giveUpAt=_iso(now - timedelta(minutes=30)),
            at=_iso(now - timedelta(days=7, minutes=5)), commentAt=_iso(now - timedelta(days=7, minutes=5)))

    studio._retry_pending_replies(now, limit=500)

    row = _row(row_id)
    assert row["processing"] is False and not row.get("retryAfter") and not row.get("parkedReason")
    assert studio.reply_log_outcome(row) == "missed"
    assert studio._person_replied_rule_ids(OWNER, PAGE, "901004") == set()
