"""Bug hunt (group b24-studio-tickets-stop): Ads Studio stop-request tickets, the desk's numbers and the
diagnostics queue and baseline lines. Every test here failed before its fix, except the one named a guard
(it keeps what the fix must not change: a stop ticket whose stop row is still open stays urgent).

* server-studio-43#1: a stop request's ticket whose stop row was resolved (the ad was Stopped, or Meta paused
  it) became a plain question only when the customer wrote while the ticket was still ``resolved``. Once the
  team had moved it first (a message, ``answered``, ``waiting_customer`` or ``open``), the customer's reply
  brought it back as an URGENT stop request: the stop-request due time, pinned on top of the team's list and
  counted in the desk's ``stopTicketsOpen`` with no stop request open. The team's own move kept it urgent too.
* server-studio-42#1: the desk's ``stopTicketsOpen`` (the overlap the desk badge and the owner dashboard
  subtract) counted every open ticket of kind ``stop_request``, also one whose stop row was resolved, so a
  reopened ticket cancelled out a real stop request on the desk badge and vanished from the dashboard.
* server-studio-38#1: the diagnostics ticket queue and the ticket first-response time started the team's clock
  at the ticket's ``createdAt`` even when a reopen had started the desk's due time again, so a stop request's
  follow-up was "waiting past the target" the moment it arrived and its answer a multi-day miss. A handled
  stop ticket the team's message or an answered -> open reply turned into a question (no reopenedAt) stays
  with the stop queue, never timed from createdAt.
* server-studio-38#2: B5 (draft -> FIRST submit) counted a request withdrawn back to Draft and sent again with
  its later resubmit time.

Every test builds its own users (unique e-mails per run) and removes every row they own afterwards.
"""

import copy
import os
import secrets
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.main import app
from server.rate_limiter import reset_rate_limit
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id
from server.systems.ads_studio import studio_diagnostics, studio_settings, studio_stop, studio_support
from server.systems.ads_studio.studio_hours import iso, target_due_at
from server.systems.ads_studio.studio_settings import DEFAULTS
from server.systems.ads_studio.studio_types import SUPPORT_TICKETS_TYPE

TAG = secrets.token_hex(4)
PASSWORD = "BugHuntStopTicketsPassword123!"
_HASH = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
client = TestClient(app, headers={"Origin": "http://testserver"})
CAMPAIGNS = "adCampaignRequests"
CUSTOMER_PERMISSIONS = {CAMPAIGNS: ["viewOwn", "add", "editOwn", "deleteOwn", "submitOwn", "stopOwn"]}
UTC = timezone.utc
THURSDAY_OPEN = datetime(2026, 9, 24, 8, 30, tzinfo=UTC)  # Thu 10:30 in Tripoli: working hours (Sun-Thu 09:00-17:00)
TEAM_MOVES = ("message", "answered", "waiting_customer", "open")
_USERS: list[str] = []
_counter = [0]


def _insert_user(label: str, role: str, permissions: dict) -> dict:
    _counter[0] += 1
    stamp = now_ms()
    user_id = new_id("bhstop_user")
    email = f"bug-hunt-stop-{label}-{TAG}-{_counter[0]}@tests.albayanhub.com"
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                "VALUES (:id,:name,:email,:role,:permissions,:hash,:salt,:algo,:iterations,false,:stamp,NULL,:stamp)"
            ),
            {"id": user_id, "name": f"Stop {label}", "email": email, "role": role, "permissions": json_dumps(permissions),
             "hash": _HASH.hash_hex, "salt": _HASH.salt_hex, "algo": _HASH.algo, "iterations": _HASH.iterations,
             "stamp": stamp},
        )
    response = client.post("/api/auth/login", json={"email": email, "password": PASSWORD})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    _USERS.append(user_id)
    return {"id": user_id, "email": email, "cookies": cookies}


@pytest.fixture(scope="module")
def people():
    init_db()
    return {
        "owner": _insert_user("owner", "Employee", CUSTOMER_PERMISSIONS),
        "admin": _insert_user("admin", "Admin", {}),
    }


@pytest.fixture(autouse=True)
def _isolated(people):
    """Settings rows put back exactly, every row of this module's users removed, rate limits reset."""
    with db_conn() as conn:
        saved = [dict(row) for row in conn.execute(text("SELECT * FROM entities WHERE type = 'studioSettings'")).mappings().all()]
    for uid in _USERS:
        for bucket in ("ad-studio:mutations", "studio:ticket-write", "studio:ticket-read", "studio:staff-ticket-write",
                       "studio:staff-ticket-read", "studio:activity-read"):
            reset_rate_limit(f"{bucket}:{uid}")
    studio_stop.reset_pulse_cache()
    yield
    with db_conn() as conn:
        for chunk in (_USERS[i:i + 50] for i in range(0, len(_USERS), 50)):
            params = {f"u{i}": uid for i, uid in enumerate(chunk)}
            names = ", ".join(f":u{i}" for i in range(len(chunk)))
            conn.execute(text(f"DELETE FROM entities WHERE created_by IN ({names})"), params)
        conn.execute(text("DELETE FROM entities WHERE type = 'studioSettings'"))
        for row in saved:
            conn.execute(
                text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                     "VALUES (:type,:id,:data_json,:deleted,:created_at,:created_by,:last_modified)"),
                row,
            )


def _services_on() -> None:
    record = studio_settings.read_setting("rollout")
    studio_settings.save_setting("rollout", {"services": {"help": "on", "stopRequest": "on", "tiktok": "off"}},
                                 record["version"], "", "2026-09-25T00:00:00Z", audit=lambda *args: None)


def _fix_clock(monkeypatch, moment: datetime) -> None:
    monkeypatch.setattr(studio_stop, "utc_now", lambda: moment)
    monkeypatch.setattr(studio_support, "utc_now", lambda: moment)


def _campaign(owner_id: str, label: str, status: str = "Approved", **data) -> str:
    campaign_id = f"bhstop_{label}_{TAG}_{secrets.token_hex(3)}"
    stamp = now_ms()
    body = {"id": campaign_id, "createdBy": owner_id, "_created": stamp, "_lastModified": stamp, "_deleted": False,
            "name": f"Stop ad {label}", "status": status, "creativeImages": ["data:image/png;base64,AAAA"],
            "studioRef": "ALB-S-ABCDEFGH", **data}
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:type,:id,:data,false,:stamp,:owner,:stamp)"),
            {"type": CAMPAIGNS, "id": campaign_id, "data": json_dumps(body), "stamp": stamp, "owner": owner_id},
        )
    return campaign_id


def _ticket(ticket_id: str) -> dict:
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json FROM entities WHERE type = :t AND id = :id"),
                           {"t": SUPPORT_TICKETS_TYPE, "id": ticket_id}).mappings().first()
    return json_loads(row["data_json"])


def _ask(user: dict, campaign_id: str):
    return client.post(f"/api/ad-studio/campaigns/{campaign_id}/stop-request",
                       json={"operationId": f"stop-{secrets.token_hex(6)}"}, cookies=user["cookies"])


def _customer_message(user: dict, ticket_id: str, words: str):
    return client.post(f"/api/studio/tickets/{ticket_id}/messages",
                       json={"text": words, "operationId": f"reply-{secrets.token_hex(5)}"}, cookies=user["cookies"])


def _staff_message(admin: dict, ticket_id: str, words: str):
    return client.post(f"/api/studio/staff/tickets/{ticket_id}/messages",
                       json={"text": words, "operationId": f"answer-{secrets.token_hex(5)}"}, cookies=admin["cookies"])


def _staff_status(admin: dict, ticket_id: str, status: str):
    return client.post(f"/api/studio/staff/tickets/{ticket_id}/status",
                       json={"status": status, "operationId": f"staff-{secrets.token_hex(5)}"}, cookies=admin["cookies"])


def _team_move(admin: dict, ticket_id: str, move: str):
    """The team's step on the ticket: a written answer, or one of the staff statuses."""
    if move == "message":
        return _staff_message(admin, ticket_id, "Your ad is stopped.")
    return _staff_status(admin, ticket_id, move)


def _desk() -> dict:
    with db_conn() as conn:
        return studio_stop.desk_counts(conn)


def _delta(after: dict, before: dict) -> dict:
    return {key: after[key] - before[key] for key in ("openTickets", "stopTicketsOpen", "stopRequests", "unresolvedTickets")}


def _active_view(admin: dict, ticket_id: str) -> dict:
    response = client.get("/api/studio/staff/tickets", params={"status": "active", "limit": 50}, cookies=admin["cookies"])
    assert response.status_code == 200, response.text
    found = [item for item in response.json()["tickets"] if item["id"] == ticket_id]
    assert len(found) == 1, [item["id"] for item in response.json()["tickets"]]
    return found[0]


def _handled_stop_ticket(owner: dict, label: str) -> tuple[str, str]:
    """A stop request whose stop row, and so its ticket, the system resolved: the ad was Stopped."""
    campaign_id = _campaign(owner["id"], label)
    asked = _ask(owner, campaign_id)
    assert asked.status_code == 200, asked.text
    ticket_id = asked.json()["ticket"]["id"]
    opened = _ticket(ticket_id)
    assert (opened["kind"], opened["priority"], opened["status"]) == ("stop_request", "urgent", "open")
    assert studio_stop.resolve_stop_request(campaign_id, "stopped", THURSDAY_OPEN) is True
    stored = _ticket(ticket_id)
    assert stored["status"] == "resolved" and stored["resolvedBy"] == "system" and stored["stopHandled"] is True
    return campaign_id, ticket_id


def _old_team_reopen(ticket_id: str, settings: dict) -> None:
    """The row the team's Reopen of a handled stop ticket stored before this fix, written raw (an old record,
    not made through today's routes): open, still urgent and kind stop_request, due at the stop-request target."""
    data = _ticket(ticket_id)
    data.update({"status": "open", "dueAt": iso(target_due_at("stop_request", THURSDAY_OPEN, settings)),
                 "reopenedAt": iso(THURSDAY_OPEN), "resolvedAt": None, "updatedAt": iso(THURSDAY_OPEN)})
    with db_conn() as conn:
        conn.execute(text("UPDATE entities SET data_json = :d WHERE type = :t AND id = :id"),
                     {"d": json_dumps(data), "t": SUPPORT_TICKETS_TYPE, "id": ticket_id})


# ------------------------------------------------------------------ server-studio-43#1: the customer's reply


@pytest.mark.parametrize("move", TEAM_MOVES)
def test_customer_reply_after_the_team_moved_a_handled_stop_ticket_is_a_plain_question(people, monkeypatch, move):
    """Before: after a team move on a system-resolved stop ticket, the customer's reply made it urgent again (stop due, pinned, stopOpen)."""
    _fix_clock(monkeypatch, THURSDAY_OPEN)
    _services_on()
    owner, admin = people["owner"], people["admin"]
    settings = studio_settings.read_all_settings()
    base = _desk()
    _campaign_id, ticket_id = _handled_stop_ticket(owner, f"reply{move}")
    assert _team_move(admin, ticket_id, move).status_code == 200

    replied = _customer_message(owner, ticket_id, "Thanks!")
    assert replied.status_code == 200, replied.text
    view = replied.json()["ticket"]
    assert (view["status"], view["priority"], view["kind"]) == ("open", "normal", "question")
    stored = _ticket(ticket_id)
    assert stored["dueAt"] == iso(target_due_at("ticket", THURSDAY_OPEN, settings))  # the plain ticket target
    assert stored["dueAt"] != iso(target_due_at("stop_request", THURSDAY_OPEN, settings))
    # One open plain ticket for the team; no stop request is open, so nothing is in the overlap.
    assert _delta(_desk(), base) == {"openTickets": 1, "stopTicketsOpen": 0, "stopRequests": 0, "unresolvedTickets": 1}
    listed = _active_view(admin, ticket_id)
    assert listed["priority"] == "normal" and "stopOpen" not in listed  # not pinned with the urgent work


# ------------------------------------------------------------------ server-studio-43#1: the team's own move


@pytest.mark.parametrize("move", TEAM_MOVES)
def test_team_move_on_a_handled_stop_ticket_drops_the_urgent_pin(people, monkeypatch, move):
    """Before: a team answer or status change on a stop ticket whose stop row was resolved kept it urgent and pinned as a stop request."""
    _fix_clock(monkeypatch, THURSDAY_OPEN)
    _services_on()
    owner, admin = people["owner"], people["admin"]
    settings = studio_settings.read_all_settings()
    base = _desk()
    _campaign_id, ticket_id = _handled_stop_ticket(owner, f"team{move}")

    moved = _team_move(admin, ticket_id, move)
    assert moved.status_code == 200, moved.text
    view = moved.json()["ticket"]
    assert view["status"] == ("answered" if move == "message" else move)
    assert (view["priority"], view["kind"]) == ("normal", "question")
    listed = _active_view(admin, ticket_id)
    assert listed["priority"] == "normal" and "stopOpen" not in listed
    stored = _ticket(ticket_id)
    assert stored["dueAt"] == (iso(target_due_at("ticket", THURSDAY_OPEN, settings)) if move == "open" else None)
    reopened = int(move == "open")
    assert _delta(_desk(), base) == {"openTickets": reopened, "stopTicketsOpen": 0, "stopRequests": 0, "unresolvedTickets": 1}


def test_stop_ticket_resolved_by_hand_while_its_stop_request_is_open_stays_urgent_after_a_team_move(people, monkeypatch):
    """Guard (passed before too): a stop ticket resolved by hand while its stop row is open stays urgent through team moves."""
    _fix_clock(monkeypatch, THURSDAY_OPEN)
    _services_on()
    owner, admin = people["owner"], people["admin"]
    campaign_id = _campaign(owner["id"], "byhand")
    asked = _ask(owner, campaign_id)
    assert asked.status_code == 200, asked.text
    ticket_id = asked.json()["ticket"]["id"]
    assert _staff_status(admin, ticket_id, "resolved").status_code == 200
    for move in ("message", "open"):
        moved = _team_move(admin, ticket_id, move)
        assert moved.status_code == 200, moved.text
        assert (moved.json()["ticket"]["priority"], moved.json()["ticket"]["kind"]) == ("urgent", "stop_request")
    assert studio_stop.resolve_stop_request(campaign_id, "stopped", THURSDAY_OPEN) is True


# ------------------------------------------------------------------ server-studio-42#1: the desk's overlap


def test_pulse_counts_a_team_reopened_handled_stop_ticket_once(people, monkeypatch):
    """Before: a stop ticket the team reopened after its stop row resolved counted in stopTicketsOpen, cancelling a real stop request."""
    _fix_clock(monkeypatch, THURSDAY_OPEN)
    _services_on()
    owner, admin = people["owner"], people["admin"]

    def pulse() -> dict:
        studio_stop.reset_pulse_cache()
        response = client.get("/api/studio/staff/pulse", cookies=admin["cookies"])
        assert response.status_code == 200, response.text
        return response.json()

    base = pulse()
    _campaign_a, ticket_a = _handled_stop_ticket(owner, "reopened")
    assert _staff_status(admin, ticket_a, "open").status_code == 200
    # A second stop request whose ad is not stopped yet; the team answered its ticket.
    campaign_b = _campaign(owner["id"], "stillopen")
    asked = _ask(owner, campaign_b)
    assert asked.status_code == 200, asked.text
    assert _staff_message(admin, asked.json()["ticket"]["id"], "We are stopping it now.").status_code == 200

    after = pulse()
    delta = {key: after[key] - base[key] for key in ("openTickets", "stopTicketsOpen", "stopRequests")}
    # The reopened ticket is an open ticket of its own; the open stop request is counted by its queue row.
    assert delta == {"openTickets": 1, "stopTicketsOpen": 0, "stopRequests": 1}
    assert studio_stop.resolve_stop_request(campaign_b, "stopped", THURSDAY_OPEN) is True


def test_desk_overlap_leaves_out_a_stored_open_ticket_whose_stop_request_is_resolved(people, monkeypatch):
    """Before: an old row left open as an urgent stop ticket after its stop row resolved counted in stopTicketsOpen."""
    _fix_clock(monkeypatch, THURSDAY_OPEN)
    _services_on()
    owner = people["owner"]
    settings = studio_settings.read_all_settings()
    base = _desk()
    _campaign_id, ticket_id = _handled_stop_ticket(owner, "oldreopen")
    _old_team_reopen(ticket_id, settings)

    assert _delta(_desk(), base) == {"openTickets": 1, "stopTicketsOpen": 0, "stopRequests": 0, "unresolvedTickets": 1}
    stored = _ticket(ticket_id)  # a read rewrites nothing: the old row keeps its stored shape
    assert (stored["status"], stored["priority"], stored["kind"]) == ("open", "urgent", "stop_request")
    # The open stop request of another ad still counts once: its open ticket is the overlap.
    campaign_b = _campaign(owner["id"], "overlap")
    assert _ask(owner, campaign_b).status_code == 200
    assert _delta(_desk(), base) == {"openTickets": 2, "stopTicketsOpen": 1, "stopRequests": 1, "unresolvedTickets": 2}
    assert studio_stop.resolve_stop_request(campaign_b, "stopped", THURSDAY_OPEN) is True


def test_customer_message_on_a_stored_open_handled_stop_ticket_restarts_a_plain_due_time(people, monkeypatch):
    """Before: the customer's message on such an old open row kept it urgent, due at the stop-request target."""
    _fix_clock(monkeypatch, THURSDAY_OPEN)
    _services_on()
    owner = people["owner"]
    settings = studio_settings.read_all_settings()
    base = _desk()
    _campaign_id, ticket_id = _handled_stop_ticket(owner, "oldreply")
    _old_team_reopen(ticket_id, settings)

    replied = _customer_message(owner, ticket_id, "Is my ad stopped?")
    assert replied.status_code == 200, replied.text
    view = replied.json()["ticket"]
    assert (view["status"], view["priority"], view["kind"]) == ("open", "normal", "question")
    assert _ticket(ticket_id)["dueAt"] == iso(target_due_at("ticket", THURSDAY_OPEN, settings))
    assert _delta(_desk(), base) == {"openTickets": 1, "stopTicketsOpen": 0, "stopRequests": 0, "unresolvedTickets": 1}


# ------------------------------------------------------------------ server-studio-38#1: the ticket queue after a reopen


def _ticket_lines(tickets: list[dict], settings: dict, now: datetime) -> tuple[dict, dict | None]:
    ops = studio_diagnostics.compute_operations({"tickets": tickets}, settings, now)
    return ops["queues"]["tickets"], ops["staffTimes"]["ticketFirstResponse"]


def test_ticket_queue_times_a_ticket_reopened_before_any_answer_from_its_reopen():
    """Before: a ticket reopened before any team answer was timed from createdAt: overdue at once, then a multi-day miss."""
    settings = copy.deepcopy(DEFAULTS)  # Sun-Thu 09:00-17:00 Tripoli, tickets 240 working minutes
    created = datetime(2026, 11, 15, 8, 0, tzinfo=UTC)  # Sunday 10:00 in Tripoli
    reopened = datetime(2026, 11, 18, 8, 0, tzinfo=UTC)  # Wednesday 10:00: due 14:00 Tripoli (12:00Z)
    waiting = {"kind": "question", "status": "open", "createdAt": iso(created), "reopenedAt": iso(reopened), "firstStaffAt": None}
    line, _times = _ticket_lines([waiting], settings, reopened + timedelta(minutes=30))
    assert (line["met"], line["missed"], line["waitingOverdue"]) == (0, 0, 0)
    late, _times = _ticket_lines([waiting], settings, datetime(2026, 11, 18, 12, 30, tzinfo=UTC))
    assert (late["missed"], late["waitingOverdue"]) == (1, 1)  # past the due time counted from the reopen

    answered = {**waiting, "status": "answered", "firstStaffAt": iso(reopened + timedelta(hours=1))}
    line, times = _ticket_lines([answered], settings, reopened + timedelta(hours=2))
    assert (line["met"], line["missed"], line["percent"]) == (1, 0, 100.0)
    assert times == {"p50": 60.0, "p90": 60.0, "unit": "minutes", "sample": 1}

    # A reopen AFTER the team's first answer keeps that answer, timed from createdAt (it already happened).
    first_then_reopened = {"kind": "question", "status": "open", "createdAt": iso(created),
                           "firstStaffAt": iso(created + timedelta(hours=1)), "reopenedAt": iso(reopened)}
    line, times = _ticket_lines([first_then_reopened], settings, reopened + timedelta(hours=2))
    assert (line["met"], line["missed"]) == (1, 0) and times["p50"] == 60.0
    # A row without reopenedAt (every older ticket) is timed from createdAt as before.
    older = {"kind": "question", "status": "open", "createdAt": iso(created), "firstStaffAt": None}
    line, _times = _ticket_lines([older], settings, reopened + timedelta(minutes=30))
    assert (line["missed"], line["waitingOverdue"]) == (1, 1)


def test_stop_follow_up_is_judged_from_the_reopen_like_the_desk(people, monkeypatch):
    """Before: a stop request's follow-up days later was overdue in the diagnostics (not on the desk), then a 73-hour miss."""
    owner, admin = people["owner"], people["admin"]
    sunday = datetime(2026, 11, 15, 8, 0, tzinfo=UTC)  # Sunday 10:00 in Tripoli
    _fix_clock(monkeypatch, sunday)
    _services_on()
    settings = studio_settings.read_all_settings()
    campaign_id = _campaign(owner["id"], "followup")
    asked = _ask(owner, campaign_id)
    assert asked.status_code == 200, asked.text
    ticket_id = asked.json()["ticket"]["id"]
    stopped = sunday + timedelta(minutes=50)  # the ad was Stopped 50 minutes later, before any team message
    _fix_clock(monkeypatch, stopped)
    assert studio_stop.resolve_stop_request(campaign_id, "stopped", stopped) is True
    assert _ticket(ticket_id)["resolvedBy"] == "system"

    wednesday = datetime(2026, 11, 18, 8, 0, tzinfo=UTC)
    _fix_clock(monkeypatch, wednesday)
    replied = _customer_message(owner, ticket_id, "When is my refund?")
    assert replied.status_code == 200, replied.text
    assert replied.json()["ticket"]["kind"] == "question"
    stored = _ticket(ticket_id)
    assert stored["dueAt"] == iso(target_due_at("ticket", wednesday, settings)) and stored["firstStaffAt"] is None

    def line(now: datetime) -> tuple[dict, dict | None]:
        with db_conn() as conn:  # the real projection, this test's tickets only
            rows = [row for row in studio_diagnostics.load_ticket_rows(conn) if row["ownerId"] == owner["id"]]
        assert len(rows) == 1
        return _ticket_lines(rows, settings, now)

    check = wednesday + timedelta(minutes=30)
    assert studio_support._parse(stored["dueAt"]) > check  # the desk: not overdue yet
    tickets, _times = line(check)
    assert (tickets["missed"], tickets["waitingOverdue"]) == (0, 0)

    _fix_clock(monkeypatch, wednesday + timedelta(hours=1))
    assert _staff_message(admin, ticket_id, "Your refund is on its way.").status_code == 200
    tickets, times = line(wednesday + timedelta(hours=2))
    assert (tickets["met"], tickets["missed"]) == (1, 0)
    assert times == {"p50": 60.0, "p90": 60.0, "unit": "minutes", "sample": 1}


def test_team_answer_on_a_handled_stop_ticket_stays_out_of_the_ticket_queue(people, monkeypatch):
    """Before: the team's message demoted a handled stop ticket to a question timed from createdAt: its stop phase a 2-day ticket miss."""
    owner, admin = people["owner"], people["admin"]
    sunday = datetime(2026, 11, 15, 8, 0, tzinfo=UTC)  # Sunday 10:00 in Tripoli
    _fix_clock(monkeypatch, sunday)
    _services_on()
    settings = studio_settings.read_all_settings()
    campaign_id = _campaign(owner["id"], "teamconfirm")
    asked = _ask(owner, campaign_id)
    assert asked.status_code == 200, asked.text
    ticket_id = asked.json()["ticket"]["id"]
    stopped = sunday + timedelta(minutes=50)
    _fix_clock(monkeypatch, stopped)
    assert studio_stop.resolve_stop_request(campaign_id, "stopped", stopped) is True

    def line(now: datetime) -> tuple[dict, dict | None]:
        with db_conn() as conn:  # the real projection, this test's tickets only
            rows = [row for row in studio_diagnostics.load_ticket_rows(conn) if row["ownerId"] == owner["id"]]
        assert len(rows) == 1
        return _ticket_lines(rows, settings, now)

    tuesday = datetime(2026, 11, 17, 8, 0, tzinfo=UTC)
    _fix_clock(monkeypatch, tuesday)
    assert _staff_message(admin, ticket_id, "Your ad is stopped.").status_code == 200
    stored = _ticket(ticket_id)
    assert (stored["kind"], stored["status"], stored.get("reopenedAt")) == ("question", "answered", None)
    tickets, times = line(tuesday + timedelta(hours=1))
    assert (tickets["sample"], tickets["missed"], tickets["waitingOverdue"]) == (0, 0, 0) and times is None

    # The customer's reply (answered -> open, no reopenedAt) and the team's next answer stay out too: the
    # first team answer is the stop phase's confirmation, so no start other than createdAt is stored.
    wednesday = datetime(2026, 11, 18, 8, 0, tzinfo=UTC)
    _fix_clock(monkeypatch, wednesday)
    assert _customer_message(owner, ticket_id, "Thanks!").status_code == 200
    assert _ticket(ticket_id).get("reopenedAt") is None
    tickets, times = line(wednesday + timedelta(days=2))  # long past any due time
    assert (tickets["sample"], tickets["missed"], tickets["waitingOverdue"]) == (0, 0, 0) and times is None
    _fix_clock(monkeypatch, wednesday + timedelta(hours=1))
    assert _staff_message(admin, ticket_id, "You are welcome.").status_code == 200
    tickets, times = line(wednesday + timedelta(hours=2))
    assert tickets["sample"] == 0 and times is None


def test_ticket_queue_leaves_out_handled_stop_tickets_unless_reopened_before_any_answer():
    """Before: a stop ticket demoted after its stop row resolved, with no reopen first, was timed from createdAt in the ticket queue."""
    settings = copy.deepcopy(DEFAULTS)
    created = datetime(2026, 11, 15, 8, 0, tzinfo=UTC)  # Sunday 10:00 in Tripoli
    answered = iso(datetime(2026, 11, 17, 8, 0, tzinfo=UTC))
    reopened = datetime(2026, 11, 18, 8, 0, tzinfo=UTC)
    now = reopened + timedelta(hours=2)
    base = {"kind": "question", "createdAt": iso(created)}
    left_out = [
        {**base, "status": "answered", "firstStaffAt": answered, "stopHandled": True},
        {**base, "status": "open", "firstStaffAt": answered, "stopHandled": 1},  # SQLite's JSON true
        {**base, "status": "open", "firstStaffAt": None, "stopHandled": "true"},  # PostgreSQL's JSON true, no reopen
        {**base, "status": "answered", "firstStaffAt": answered, "resolvedBy": "system"},  # older row, no stopHandled
        # Reopened after the team's first answer: which answer followed which reopen is not stored.
        {**base, "status": "open", "firstStaffAt": answered, "reopenedAt": iso(reopened), "stopHandled": True},
    ]
    for row in left_out:
        line, times = _ticket_lines([row], settings, now)
        assert line["sample"] == 0 and times is None, row
    # Reopened before any team answer: the follow-up is timed from the reopen, never from createdAt.
    follow_up = {**base, "status": "answered", "reopenedAt": iso(reopened), "stopHandled": True,
                 "firstStaffAt": iso(reopened + timedelta(hours=1))}
    line, times = _ticket_lines([follow_up], settings, now)
    assert (line["met"], line["missed"]) == (1, 0) and times["p50"] == 60.0
    # A plain question the team answered stays counted from createdAt (resolvedBy 'team' is no stop marker).
    plain = {**base, "status": "answered", "firstStaffAt": iso(created + timedelta(hours=1)), "resolvedBy": "team"}
    line, times = _ticket_lines([plain], settings, now)
    assert (line["met"], line["missed"]) == (1, 0) and times["p50"] == 60.0


# ------------------------------------------------------------------ server-studio-38#2: B5 and a withdrawn request


def _b5_row(owner_id: str, label: str, created: datetime, **data) -> str:
    row_id = f"bhstop_b5_{label}_{TAG}_{secrets.token_hex(3)}"
    stamp = int(created.timestamp() * 1000)
    body = {"id": row_id, "createdBy": owner_id, "name": f"B5 {label}", **data}
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:type,:id,:data,false,:stamp,:owner,:stamp)"),
            {"type": CAMPAIGNS, "id": row_id, "data": json_dumps(body), "stamp": stamp, "owner": owner_id},
        )
    return row_id


def test_b5_leaves_out_a_request_withdrawn_back_to_draft(people):
    """Before: B5 counted a request withdrawn back to Draft and sent again with its resubmit time (240 h, not 24 h)."""
    owner = people["owner"]
    created = datetime(2026, 11, 1, 8, 0, tzinfo=UTC)
    approved_at = iso(created + timedelta(days=10, hours=5))
    # First sent after 24 h, withdrawn an hour later, sent again on day 10 and approved.
    _b5_row(owner["id"], "resent", created, status="Approved", submittedAt=iso(created + timedelta(days=10)),
            withdrawnAt=iso(created + timedelta(days=1, hours=1)), reviewedAt=approved_at, approvedAt=approved_at,
            reviewHistory=[{"decision": "Approved", "reviewedAt": approved_at}])
    # Withdrawn and not sent again: only the latest withdraw time is kept, so it looks exactly like a request
    # withdrawn, sent again and withdrawn again, whose stored submit is not its first.
    _b5_row(owner["id"], "withdrawn", created, status="Draft", submittedAt=iso(created + timedelta(hours=30)),
            withdrawnAt=iso(created + timedelta(hours=31)))
    _b5_row(owner["id"], "plain", created, status="Submitted", submittedAt=iso(created + timedelta(hours=2)))
    with db_conn() as conn:  # the real projection, this test's rows only
        rows = [row for row in studio_diagnostics.load_campaign_rows(conn) if row["ownerId"] == owner["id"]]
    assert len(rows) == 3
    report = studio_diagnostics.compute_diagnostics(rows, {}, created + timedelta(days=12))
    assert report["baselines"]["B5"] == {"value": 2.0, "unit": "hours", "sample": 1}  # only the plain request
    assert report["baselines"]["B1"] == {"value": 5.0, "unit": "hours", "sample": 1}  # the latest cycle, unchanged
