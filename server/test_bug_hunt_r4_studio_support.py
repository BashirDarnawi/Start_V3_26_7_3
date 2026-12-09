"""Bug hunt round 4: the Studio help desk (server/systems/ads_studio/studio_support.py).

* A customer cancels a TikTok request by resolving its ticket. When the team then answered that
  ticket (or moved it by hand) before the customer wrote again, the ticket was no longer
  ``resolved``, so the customer's next message, and their reopen, skipped the step that puts a
  cancelled request back to ``open``: an open ticket labelled "Cancelled by you", missing from the
  team's active TikTok list, that the team could not move (409 TICKET_CLOSED). Now a customer's
  message or reopen on any ticket whose request is cancelled opens the service again, inside the
  TikTok cap.

Run: python -m pytest server/test_bug_hunt_r4_studio_support.py -q
"""

import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

from server.test_studio_tiktok import (  # noqa: F401  (the underscore names in the second line are fixtures)
    _audits, _customer, _error, _op, _row, _sent, _step, client, staff,
    _database, _desk_rows_cleanup, _tiktok_on_and_no_rate_limits,
)


def _post(user, path, body):
    return client.post(f"/api/studio/{path}", json=body, cookies=user["cookies"])


def _cancel_then_team_answers(owner, staff, handle):
    view = _sent(owner, handle=handle)
    resolved = _post(owner, f"tickets/{view['id']}/resolve", {"operationId": _op("r")})
    assert resolved.status_code == 200 and resolved.json()["ticket"]["tiktok"]["state"] == "cancelled"
    answer = _post(staff["admin"], f"staff/tickets/{view['id']}/messages", {"text": "Why did you cancel?", "operationId": _op("a")})
    assert answer.status_code == 200, answer.text
    assert answer.json()["ticket"]["status"] == "answered"
    assert _row(view["id"])["tiktokState"] == "cancelled"  # a team answer alone never undoes the customer's cancel
    return view["id"]


def test_customer_message_after_a_team_answer_reopens_the_cancelled_tiktok_request(staff):
    owner = _customer("r4-message")
    ticket = _cancel_then_team_answers(owner, staff, "@r4message")
    spoke = _post(owner, f"tickets/{ticket}/messages", {"text": "Please go ahead", "operationId": _op("m")})
    assert spoke.status_code == 200, spoke.text
    assert spoke.json()["ticket"]["status"] == "open" and spoke.json()["ticket"]["tiktok"]["state"] == "open"
    active = client.get("/api/studio/staff/tiktok", params={"state": "active"}, cookies=staff["admin"]["cookies"]).json()
    assert ticket in [r["id"] for r in active["requests"]]
    assert _step(staff["admin"], ticket, "in_progress").status_code == 200  # the team can work it again


def test_customer_reopen_after_a_team_answer_reopens_the_cancelled_tiktok_request(staff):
    owner = _customer("r4-reopen")
    ticket = _cancel_then_team_answers(owner, staff, "@r4reopen")
    operation = _op("o")
    reopened = _post(owner, f"tickets/{ticket}/reopen", {"operationId": operation})
    assert reopened.status_code == 200, reopened.text
    assert reopened.json()["ticket"]["status"] == "answered" and reopened.json()["ticket"]["tiktok"]["state"] == "open"
    last = [a for a in _audits(ticket) if a["action"] == "ticket_status"][-1]["details"]
    assert (last["tiktokStateBefore"], last["tiktokState"], last["status"]) == ("cancelled", "open", "answered")
    # Asking again changes nothing and writes nothing.
    count = len(_audits(ticket))
    again = _post(owner, f"tickets/{ticket}/reopen", {"operationId": _op("o")})
    assert again.status_code == 200 and again.json()["ticket"]["tiktok"]["state"] == "open"
    assert len(_audits(ticket)) == count


def test_reopening_the_cancelled_request_after_a_team_answer_stays_inside_the_tiktok_cap(staff):
    owner = _customer("r4-cap")
    ticket = _cancel_then_team_answers(owner, staff, "@r4cap0")
    others = [_sent(owner, handle=f"@r4cap{i}") for i in range(1, 4)]  # the cancelled one freed its place: three in progress
    _error(_post(owner, f"tickets/{ticket}/messages", {"text": "Please go ahead", "operationId": _op("m")}), 409, "TICKET_OPEN_LIMIT")
    _error(_post(owner, f"tickets/{ticket}/reopen", {"operationId": _op("o")}), 409, "TICKET_OPEN_LIMIT")
    row = _row(ticket)
    assert row["tiktokState"] == "cancelled" and row["status"] == "answered" and row["messageCount"] == 2
    assert _step(staff["admin"], others[0]["id"], "declined", en="Not now.", ar="ليس الآن.").status_code == 200
    spoke = _post(owner, f"tickets/{ticket}/messages", {"text": "Please go ahead", "operationId": _op("m")})
    assert spoke.status_code == 200 and spoke.json()["ticket"]["tiktok"]["state"] == "open"
    assert client.get("/api/studio/tiktok/requests", cookies=owner["cookies"]).json()["openCount"] == 3


def test_a_team_status_change_leaves_the_cancel_and_the_customer_can_still_undo_it(staff):
    owner = _customer("r4-team-status")
    view = _sent(owner, handle="@r4status")
    assert _post(owner, f"tickets/{view['id']}/resolve", {"operationId": _op("r")}).status_code == 200
    moved = _post(staff["admin"], f"staff/tickets/{view['id']}/status", {"status": "waiting_customer", "operationId": _op("s")})
    assert moved.status_code == 200 and moved.json()["ticket"]["tiktok"]["state"] == "cancelled"
    spoke = _post(owner, f"tickets/{view['id']}/messages", {"text": "Yes, continue", "operationId": _op("m")})
    assert spoke.status_code == 200 and spoke.json()["ticket"]["tiktok"]["state"] == "open"
