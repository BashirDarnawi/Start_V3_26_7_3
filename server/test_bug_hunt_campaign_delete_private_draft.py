"""Bug hunt b06: DELETE of a campaign request skipped the private-draft rule.

Every other campaign door (the single GET, the list, PATCH, review, stop, link, publish-status)
treats a customer's private request (a Draft, or a Changes Requested revision being reworked) as
not existing for anyone but its owner or an Admin, and answers 404. DELETE
/api/collections/adCampaignRequests/{id} checked only the "delete" grant and the deletable statuses:

* a staff account holding "Delete All Requests" (the one-click Full Administrator template grants it
  to an Employee) archived a customer's request it could not even read. The tombstone drops the
  photos and campaign requests cannot be restored, so the customer's work was gone for good
  (lens-authz#1, server-core-16#1). Staff know these ids: a request a reviewer sent back, or one the
  customer withdrew, was visible to them while it was Submitted;
* a reviewer without the grant got 403 for an existing private draft where an unknown id answers
  404, so the draft's existence leaked (the leak review loop r3 n14 closed on the review route).

The first three tests failed before the fix (the third on an old row stored with no status and its
owner only inside data); the last pins what staff and Admins may still archive.
Every test builds its own users (unique e-mails per run), and the rows they own are removed afterwards.

Run with:
  PYTHONPATH=. pytest server/test_bug_hunt_campaign_delete_private_draft.py -v
"""

import os
import secrets
import sys
from datetime import timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.main import app
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id

TAG = secrets.token_hex(4)
PASSWORD = "BugHuntB06-Harbour-Lamp-4471!"
_HASH = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
client = TestClient(app, headers={"Origin": "http://testserver"})
CAMPAIGNS = "adCampaignRequests"
CUSTOMER_PERMISSIONS = {CAMPAIGNS: ["viewOwn", "add", "editOwn", "deleteOwn", "submitOwn", "stopOwn"]}
# Every campaign action, as the Full Administrator template (src/04-permissions.js) grants it to an Employee.
EVERY_CAMPAIGN_PERMISSION = {CAMPAIGNS: ["view", "viewOwn", "add", "edit", "editOwn", "delete", "deleteOwn",
                                         "submit", "submitOwn", "review", "stop", "stopOwn"]}
PNG = (
    "data:image/png;base64,"
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4//8/AAX+Av4zEpUUAAAAAElFTkSuQmCC"
)
BUDGET_MINOR = 2500
_USERS: list[str] = []
_RAW_ROWS: list[str] = []  # rows inserted with no created_by: the teardown removes them by id
_counter = [0]


def _op(label: str) -> str:
    """An operationId of its own (letters, digits and dashes: the routes refuse an underscore)."""
    _counter[0] += 1
    return f"b06-{label}-{TAG}-{_counter[0]:04d}"


def _insert_user(label: str, role: str, permissions: dict) -> dict:
    _counter[0] += 1
    user_id = new_id("b06_user")
    email = f"bug-hunt-b06-{label}-{TAG}-{_counter[0]}@tests.albayanhub.com"
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                "VALUES (:id,:name,:email,:role,:permissions,:hash,:salt,:algo,:iterations,false,:stamp,NULL,:stamp)"
            ),
            {"id": user_id, "name": f"B06 {label}", "email": email, "role": role, "permissions": json_dumps(permissions),
             "hash": _HASH.hash_hex, "salt": _HASH.salt_hex, "algo": _HASH.algo, "iterations": _HASH.iterations,
             "stamp": stamp},
        )
    response = client.post("/api/auth/login", json={"email": email, "password": PASSWORD})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    _USERS.append(user_id)
    return {"id": user_id, "cookies": cookies}


@pytest.fixture(scope="module")
def people():
    init_db()
    admin = _insert_user("admin", "Admin", {})
    customer = _insert_user("customer", "Employee", CUSTOMER_PERMISSIONS)
    bought = client.post("/api/subscriptions/purchase", json={"serviceId": "ad_maker", "idempotencyKey": _op("sub")},
                         cookies=customer["cookies"])
    assert bought.status_code == 200, bought.text
    # Submitting holds the budget in the customer's USD wallet.
    funded = client.post("/api/wallet/top-ups", json={"userId": customer["id"], "amountMinor": 100 * BUDGET_MINOR,
                                                      "currency": "USD", "idempotencyKey": _op("topup")},
                         cookies=admin["cookies"])
    assert funded.status_code == 200, funded.text
    yield {
        "admin": admin,
        "customer": customer,
        # The lens-authz#1 account: a reviewer who was also given "Delete All Requests".
        "deleter": _insert_user("deleter", "Employee", {CAMPAIGNS: ["view", "review", "delete"]}),
        "full_template": _insert_user("full-template", "Employee", EVERY_CAMPAIGN_PERMISSION),
        "reviewer": _insert_user("reviewer", "Employee", {CAMPAIGNS: ["view", "review"]}),
    }
    with db_conn() as conn:
        params = {f"u{i}": uid for i, uid in enumerate(_USERS)}
        names = ", ".join(f":u{i}" for i in range(len(_USERS)))
        conn.execute(text(f"DELETE FROM entities WHERE created_by IN ({names})"), params)
        for row_id in _RAW_ROWS:
            conn.execute(text("DELETE FROM entities WHERE type = :t AND id = :id"), {"t": CAMPAIGNS, "id": row_id})


def _campaign_body(name: str) -> dict:
    from server.operations import _business_today  # a fixed date expires; the submit refuses a past start

    start = _business_today() + timedelta(days=60)
    return {
        "name": name, "objective": "messages", "platforms": ["facebook", "instagram"], "pageName": "B06 Test Page",
        "primaryText": "Message us for this week's offer.", "headline": "Weekly offer", "description": "B06 test.",
        "callToAction": "Send Message", "destination": "https://wa.me/218910000000", "locations": ["Tripoli, Libya"],
        "ageMin": 18, "ageMax": 55, "genders": ["all"], "languages": ["Arabic"], "interests": ["Shopping"],
        "startDate": start.isoformat(), "endDate": (start + timedelta(days=10)).isoformat(),
        "budgetMinorUSD": BUDGET_MINOR, "budgetType": "lifetime", "notes": "", "specialAdCategories": ["none"],
        "creativeImages": [PNG], "creativeAssetIds": [],
    }


def _path(campaign_id: str) -> str:
    return f"/api/collections/{CAMPAIGNS}/{campaign_id}"


def _stored(campaign_id: str) -> dict:
    with db_conn() as conn:
        row = conn.execute(
            text("SELECT data_json, deleted, last_modified FROM entities WHERE type = :t AND id = :id"),
            {"t": CAMPAIGNS, "id": campaign_id},
        ).mappings().first()
    return {"data": json_loads(row["data_json"]) or {}, "deleted": bool(row["deleted"]),
            "lastModified": int(row["last_modified"])}


def _request(people: dict, status: str) -> str:
    """One of the customer's requests in ``status``, reached through the real routes."""
    _counter[0] += 1
    campaign_id = f"b06_req_{TAG}_{_counter[0]}"
    customer = people["customer"]["cookies"]
    created = client.post(f"/api/collections/{CAMPAIGNS}",
                          json={"id": campaign_id, "data": _campaign_body(f"B06 {status} {campaign_id}")}, cookies=customer)
    assert created.status_code == 200, created.text
    if status == "Draft":
        return campaign_id
    submitted = client.post(f"/api/ad-studio/campaigns/{campaign_id}/submit",
                            json={"expectedLastModified": created.json()["lastModified"], "operationId": _op("submit")},
                            cookies=customer)
    assert submitted.status_code == 200, submitted.text
    if status == "Submitted":
        return campaign_id
    # Staff saw (and so know) the id while it was Submitted; the deleter is the reviewer who decides it.
    decided = client.post(f"/api/ad-studio/campaigns/{campaign_id}/review", json={
        "expectedLastModified": submitted.json()["lastModified"], "decision": status, "note": "Please fix the photo",
        "reviewReasonCode": "creative_quality", "operationId": _op("review"),
    }, cookies=people["deleter"]["cookies"])
    assert decided.status_code == 200 and decided.json()["data"]["status"] == status, decided.text
    return campaign_id


@pytest.mark.parametrize("status", ["Draft", "Changes Requested"])
def test_a_delete_grant_cannot_archive_a_customers_private_request(people, status):
    """Before: 200, staff holding "Delete All Requests" archived the customer's private request for good (photos stripped)."""
    campaign_id = _request(people, status)
    before = _stored(campaign_id)
    assert before["data"]["status"] == status and before["data"]["creativeImages"] == [PNG] and not before["deleted"]
    unknown = client.delete(_path(f"b06_missing_{TAG}"), cookies=people["deleter"]["cookies"])
    assert unknown.status_code == 404, unknown.text
    for staff in ("deleter", "full_template"):
        cookies = people[staff]["cookies"]
        assert client.get(_path(campaign_id), cookies=cookies).status_code == 404  # already private to staff on a read
        deleted = client.delete(_path(campaign_id), cookies=cookies)
        assert deleted.status_code == 404, (staff, deleted.text)  # before: 200 {"ok": true}
        assert deleted.json() == unknown.json(), staff  # the same answer as an id that does not exist
    assert _stored(campaign_id) == before  # not archived, photos kept, version untouched
    mine = client.get(_path(campaign_id), cookies=people["customer"]["cookies"])
    assert mine.status_code == 200, mine.text
    assert mine.json()["lastModified"] == before["lastModified"]
    assert mine.json()["data"]["creativeImages"] == [PNG]

    # The owner still archives it, and a retry still replays; the tombstone stays private to staff too.
    archived = client.delete(_path(campaign_id), cookies=people["customer"]["cookies"])
    assert archived.status_code == 200, archived.text
    replay = client.delete(_path(campaign_id), cookies=people["customer"]["cookies"])
    assert replay.status_code == 200 and replay.json()["lastModified"] == archived.json()["lastModified"], replay.text
    probe = client.delete(_path(campaign_id), cookies=people["deleter"]["cookies"])
    assert probe.status_code == 404 and probe.json() == unknown.json(), probe.text


def test_a_reviewer_without_the_grant_cannot_tell_a_private_draft_from_an_unknown_id(people):
    """Before: 403 for the customer's existing private draft while an unknown id answered 404, so the draft's existence leaked."""
    reviewer = people["reviewer"]["cookies"]
    draft = _request(people, "Draft")
    before = _stored(draft)
    unknown = client.delete(_path(f"b06_missing_{TAG}"), cookies=reviewer)
    assert unknown.status_code == 404, unknown.text
    probe = client.delete(_path(draft), cookies=reviewer)
    assert probe.status_code == 404, probe.text  # before: 403 "Forbidden"
    assert probe.json() == unknown.json()
    assert _stored(draft) == before
    # A request staff may see keeps its honest answer: no delete grant, so 403.
    submitted = _request(people, "Submitted")
    refused = client.delete(_path(submitted), cookies=reviewer)
    assert refused.status_code == 403, refused.text


def test_an_old_row_with_no_status_and_its_owner_only_in_data_stays_private_to_staff(people):
    """Before: 200, staff archived an old request stored without a status (read as Draft) and without a created_by column."""
    campaign_id = f"b06_old_{TAG}"
    _RAW_ROWS.append(campaign_id)
    stamp = now_ms()
    with db_conn() as conn:  # the old shape, inserted raw: the owner is named only inside data, no status at all
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:t,:id,:data,false,:stamp,NULL,:stamp)"),
            {"t": CAMPAIGNS, "id": campaign_id, "stamp": stamp, "data": json_dumps(
                {"id": campaign_id, "createdBy": people["customer"]["id"], "name": "Old request", "creativeImages": [PNG]})},
        )
    before = _stored(campaign_id)
    for staff in ("deleter", "reviewer"):
        probe = client.delete(_path(campaign_id), cookies=people[staff]["cookies"])
        assert probe.status_code == 404, (staff, probe.text)  # before: 200 for the deleter, 403 for the reviewer
    assert _stored(campaign_id) == before
    # Its owner, known only from data.createdBy, still archives it.
    archived = client.delete(_path(campaign_id), cookies=people["customer"]["cookies"])
    assert archived.status_code == 200, archived.text
    assert _stored(campaign_id)["deleted"] is True


def test_staff_and_admins_still_archive_what_they_may_see(people):
    """Must not break: a delete grant archives a Rejected request (and replays), Submitted stays 409, an Admin archives any draft."""
    deleter = people["deleter"]["cookies"]
    rejected = _request(people, "Rejected")
    archived = client.delete(_path(rejected), cookies=deleter)
    assert archived.status_code == 200, archived.text
    assert _stored(rejected)["deleted"] is True
    replay = client.delete(_path(rejected), cookies=deleter)
    assert replay.status_code == 200 and replay.json()["lastModified"] == archived.json()["lastModified"], replay.text
    submitted = _request(people, "Submitted")
    under_review = client.delete(_path(submitted), cookies=deleter)
    assert under_review.status_code == 409, under_review.text
    draft = _request(people, "Draft")
    by_admin = client.delete(_path(draft), cookies=people["admin"]["cookies"])
    assert by_admin.status_code == 200, by_admin.text
    assert _stored(draft)["deleted"] is True
