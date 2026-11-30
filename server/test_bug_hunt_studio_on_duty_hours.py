"""Bug hunt: the on-duty window's after-midnight part belongs to the day BEFORE (studio_hours.on_duty_at).

The rule (D11, D29; studio_hours.on_duty_at docstring): the on-duty window of a Tripoli day starts at its
closing time (a closed day or holiday: its usual opening) and ends at ``hours.onDutyUntil``; an
``onDutyUntil`` before that start runs past midnight into the next morning. on_duty_at used only TODAY's
start to decide whether a past-midnight tail existed, so whenever today's start and yesterday's start fall on
different sides of ``onDutyUntil`` the early morning was judged wrong. With the default week (Sun-Thu
09:00-17:00) and ``onDutyUntil`` 09:00 ("on duty overnight until we open"):

* Friday 02:00 (the tail of Thursday 17:00 -> Friday 09:00) withheld the urgent line, and an after-hours stop
  request answered "we handle it at the next opening" (Sunday) while Meta kept spending;
* a holiday morning after a working day withheld it the same way;
* Sunday 02:00 offered it, although Saturday's window (start 09:00 == until) is empty by the rule.

Every test here failed before the fix. The route test builds its own user and campaign rows, removes every row
it owns afterwards and puts the studio settings back exactly.
"""

import os
import secrets
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from server.db import db_conn, init_db, json_dumps, now_ms
from server.main import app
from server.rate_limiter import reset_rate_limit
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id
from server.systems.ads_studio import studio_hours, studio_settings, studio_stop

TAG = secrets.token_hex(4)
PASSWORD = "BugHuntOnDutyHoursPassword123!"
_HASH = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
client = TestClient(app, headers={"Origin": "http://testserver"})
CAMPAIGNS = "adCampaignRequests"
CUSTOMER_PERMISSIONS = {CAMPAIGNS: ["viewOwn", "add", "editOwn", "deleteOwn", "submitOwn", "stopOwn"]}
URGENT = "+218910000011"
PHONE = "+218210000012"
# Default hours: Sun-Thu 09:00-17:00 Tripoli time (UTC+2), Friday and Saturday closed. 2026-09-24 is a Thursday.
THU_2000 = datetime(2026, 9, 24, 18, 0, tzinfo=timezone.utc)   # Thu 20:00 Tripoli
FRI_0200 = datetime(2026, 9, 25, 0, 0, tzinfo=timezone.utc)    # Fri 02:00 Tripoli: tail of Thursday's window
SAT_0200 = datetime(2026, 9, 26, 0, 0, tzinfo=timezone.utc)    # Sat 02:00 Tripoli
SUN_0200 = datetime(2026, 9, 27, 0, 0, tzinfo=timezone.utc)    # Sun 02:00 Tripoli: tail of an empty Saturday window
TUE_0200 = datetime(2026, 9, 29, 0, 0, tzinfo=timezone.utc)    # Tue 02:00 Tripoli: tail of Monday's window
WED_0200 = datetime(2026, 9, 30, 0, 0, tzinfo=timezone.utc)    # Wed 02:00 Tripoli
THU_0200 = datetime(2026, 10, 1, 0, 0, tzinfo=timezone.utc)    # Thu 02:00 Tripoli
_USERS: list[str] = []
_counter = [0]


def _hours(until: str | None, **extra) -> dict:
    return {**studio_settings.default_value("hours"), "onDutyUntil": until, **extra}


# ------------------------------------------------------------------ the pure rule


def test_on_duty_until_opening_covers_friday_night_after_a_thursday():
    """Before: Fri 02:00 with onDutyUntil 09:00 was judged by Friday's own start (09:00) and withheld the line."""
    hours = _hours("09:00")
    assert studio_hours.on_duty_at(THU_2000, hours)
    assert studio_hours.on_duty_at(FRI_0200, hours)
    assert studio_hours.on_duty_at(TUE_0200, hours)
    # one minute earlier always worked; the answer no longer flips on that minute
    assert studio_hours.on_duty_at(FRI_0200, _hours("08:59"))
    assert studio_hours.on_duty_at(FRI_0200, _hours("10:00"))


def test_on_duty_until_opening_covers_a_holiday_morning_after_a_working_day():
    """Before: a holiday's 02:00 after a working Tuesday used the holiday's own start (09:00) and withheld the line."""
    holiday = _hours("09:00", holidays=[{"date": "2026-09-30", "labelEn": "", "labelAr": ""}])  # Wednesday
    assert studio_hours.on_duty_at(WED_0200, holiday)
    # the holiday's own window starts at its usual opening and equals onDutyUntil: empty, so no tail into Thursday
    assert not studio_hours.on_duty_at(THU_0200, holiday)


def test_an_empty_closed_day_window_does_not_spill_into_the_next_morning():
    """Before: Sun 02:00 used Sunday's start (17:00 > 09:00) and offered the line from Saturday's empty window."""
    hours = _hours("09:00")
    assert not studio_hours.on_duty_at(SAT_0200, hours)
    assert not studio_hours.on_duty_at(SUN_0200, hours)


def test_ramadan_last_day_window_ends_the_same_evening():
    """Before: the day after Ramadan used its own 17:00 start and treated 02:00 as a tail of a window ending 16:00."""
    # Ramadan ends on Wednesday 2026-09-30 and closes at 15:00: that day's window is 15:00-16:00, no tail.
    hours = _hours("16:00", ramadan={"from": "2026-09-20", "to": "2026-09-30", "open": "10:00", "close": "15:00"})
    assert studio_hours.on_duty_at(datetime(2026, 9, 30, 13, 30, tzinfo=timezone.utc), hours)  # Wed 15:30
    assert not studio_hours.on_duty_at(THU_0200, hours)


# ------------------------------------------------------------------ the stop-request answer


def _insert_user(label: str, role: str, permissions: dict) -> dict:
    _counter[0] += 1
    stamp = now_ms()
    user_id = new_id("bhduty_user")
    email = f"bug-hunt-on-duty-{label}-{TAG}-{_counter[0]}@tests.albayanhub.com"
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                "VALUES (:id,:name,:email,:role,:permissions,:hash,:salt,:algo,:iterations,false,:stamp,NULL,:stamp)"
            ),
            {"id": user_id, "name": f"On duty {label}", "email": email, "role": role,
             "permissions": json_dumps(permissions), "hash": _HASH.hash_hex, "salt": _HASH.salt_hex,
             "algo": _HASH.algo, "iterations": _HASH.iterations, "stamp": stamp},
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
    return {"owner": _insert_user("owner", "Employee", CUSTOMER_PERMISSIONS)}


@pytest.fixture
def isolated(people):
    """Settings rows put back exactly, every row of this module's users removed, rate limits reset."""
    with db_conn() as conn:
        saved = [dict(row) for row in conn.execute(
            text("SELECT * FROM entities WHERE type = 'studioSettings'")).mappings().all()]
    for uid in _USERS:
        for bucket in ("ad-studio:mutations", "studio:ticket-write", "studio:ticket-read"):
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
    studio_stop.reset_pulse_cache()


def _setting(key: str, **fields) -> None:
    record = studio_settings.read_setting(key)
    studio_settings.save_setting(key, fields, record["version"], "", "2026-09-25T00:00:00Z", audit=lambda *args: None)


def _campaign(owner_id: str, label: str) -> str:
    campaign_id = f"bhduty_{label}_{TAG}_{secrets.token_hex(3)}"
    stamp = now_ms()
    body = {"id": campaign_id, "createdBy": owner_id, "_created": stamp, "_lastModified": stamp, "_deleted": False,
            "name": f"On duty ad {label}", "status": "Approved", "creativeImages": ["data:image/png;base64,AAAA"],
            "studioRef": "ALB-S-ABCDEFGH"}
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:type,:id,:data,false,:stamp,:owner,:stamp)"),
            {"type": CAMPAIGNS, "id": campaign_id, "data": json_dumps(body), "stamp": stamp, "owner": owner_id},
        )
    return campaign_id


def _ask_at(monkeypatch, user: dict, moment: datetime, label: str) -> dict:
    monkeypatch.setattr(studio_stop, "utc_now", lambda: moment)
    campaign_id = _campaign(user["id"], label)
    response = client.post(f"/api/ad-studio/campaigns/{campaign_id}/stop-request",
                           json={"operationId": f"stop-{secrets.token_hex(6)}"}, cookies=user["cookies"])
    assert response.status_code == 200, response.text
    return response.json()


def test_friday_night_stop_request_offers_the_line_when_on_duty_until_opening(people, isolated, monkeypatch):
    """Before: a stop request at Fri 02:00 with onDutyUntil 09:00 got urgentContact {} ("next opening": Sunday)."""
    _setting("rollout", services={"help": "on", "stopRequest": "on", "tiktok": "off"})
    _setting("hours", onDutyUntil="09:00")
    _setting("contact", urgentWhatsapp=URGENT, phone=PHONE)
    owner = people["owner"]
    friday = _ask_at(monkeypatch, owner, FRI_0200, "friday_night")
    assert friday["afterHours"] is True
    assert friday["urgentContact"] == {"whatsapp": URGENT, "phone": PHONE}
    sunday = _ask_at(monkeypatch, owner, SUN_0200, "sunday_night")
    assert sunday["afterHours"] is True and sunday["urgentContact"] == {}
