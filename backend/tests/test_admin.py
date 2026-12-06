import sqlite3
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from deeptrace.config import settings
from deeptrace.db.models import Analysis, AssistantUsage
from deeptrace.db.session import session_scope
from deeptrace.main import app
from deeptrace.workflow import cognito_admin

from test_workflow import analyze, login

client = TestClient(app)


@pytest.fixture(autouse=True)
def isolated(monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "report_db_path", tmp_path / "deeptrace.db")
    monkeypatch.setattr(settings, "report_media_dir", tmp_path / "media")
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{tmp_path / 'workflow.db'}")
    monkeypatch.setattr(settings, "auth_enabled", True)
    monkeypatch.setattr(settings, "auth_mode", "employee")
    monkeypatch.setattr(settings, "employee_username", "dps.employee")
    monkeypatch.setattr(settings, "employee_password", "analyst-pass")
    monkeypatch.setattr(settings, "admin_username", "dps.admin")
    monkeypatch.setattr(settings, "admin_password", "admin-pass")
    monkeypatch.setattr(settings, "jwt_secret", "test-secret-that-is-long-enough-for-tests")
    monkeypatch.setattr(settings, "aasist_command", None)
    from deeptrace.db.session import reset_engine
    reset_engine()


def admin_headers():
    return login("dps.admin", "admin-pass")


@pytest.mark.parametrize("path", ["/v1/admin/overview", "/v1/admin/people", "/v1/admin/cases", "/v1/admin/detectors",
                                  "/v1/admin/assistant", "/v1/admin/audit", "/v1/admin/audit.csv"])
def test_investigators_cannot_open_the_console(path):
    assert client.get(path, headers=login("dps.employee", "analyst-pass")).status_code == 403


def test_overview_counts_cases_activity_and_flags_unreviewed_work():
    analyst = login("dps.employee", "analyst-pass")
    report = analyze(analyst)
    with session_scope() as session:
        old = session.get(Analysis, report["analysis_id"])
        old.created_at = datetime.now(timezone.utc) - timedelta(days=10)
    analyze(analyst)
    body = client.get("/v1/admin/overview?days=30", headers=admin_headers()).json()
    kpis = body["kpis"]
    assert kpis["cases_total"] == 2 and kpis["cases_open"] == 2
    assert kpis["cases_opened"] == 2
    assert kpis["active_users"] >= 1
    assert kpis["media_files"] == 2 and kpis["storage_bytes"] > 0
    assert len(body["daily"]) == 30 and sum(day["opened"] for day in body["daily"]) == 2
    assert body["media_mix"] == {"audio": 2}
    stale = [item for item in body["attention"] if item["id"] == report["analysis_id"]]
    assert stale and stale[0]["reasons"][0].startswith("Open 10 days")


def test_people_in_directory_mode_merge_accounts_with_activity():
    analyze(login("dps.employee", "analyst-pass"))
    headers = admin_headers()
    created = client.post("/v1/users", headers=headers, json={"username": "new.analyst", "password": "long-password",
                                                               "role": "investigator", "display_name": "New"})
    assert created.status_code == 200
    body = client.get("/v1/admin/people", headers=headers).json()
    assert body["source"] == "directory"
    people = {person["username"]: person for person in body["people"]}
    assert people["dps.employee"]["open_cases"] == 1 and people["dps.employee"]["managed"] is False
    assert people["dps.admin"]["is_self"] is True
    assert people["new.analyst"]["managed"] is True and people["new.analyst"]["role"] == "investigator"


def test_directory_role_and_access_changes_are_audited_and_guarded():
    headers = admin_headers()
    client.post("/v1/users", headers=headers, json={"username": "new.analyst", "password": "long-password", "role": "investigator"})
    assert client.put("/v1/admin/people/new.analyst/role", headers=headers, json={"role": "administrator"}).status_code == 204
    assert client.put("/v1/admin/people/new.analyst/enabled", headers=headers, json={"enabled": False}).status_code == 204
    people = {person["username"]: person for person in client.get("/v1/admin/people", headers=headers).json()["people"]}
    assert people["new.analyst"]["role"] == "administrator" and people["new.analyst"]["enabled"] is False
    # A disabled directory account can no longer sign in.
    assert client.post("/v1/auth/login", json={"username": "new.analyst", "password": "long-password"}).status_code == 401
    assert client.put("/v1/admin/people/dps.admin/enabled", headers=headers, json={"enabled": False}).status_code == 409
    assert client.put("/v1/admin/people/dps.employee/role", headers=headers, json={"role": "administrator"}).status_code == 404
    actions = client.get("/v1/admin/audit?actor=dps.admin", headers=headers).json()["actions"]
    assert {"USER_ROLE_CHANGED", "USER_DISABLED"} <= set(actions)
    assert client.post("/v1/admin/people", headers=headers, json={"email": "a@b.gov"}).status_code == 409


def test_reassigning_a_case_moves_the_case_and_its_saved_report():
    report = analyze(login("dps.employee", "analyst-pass"))
    headers = admin_headers()
    client.post("/v1/users", headers=headers, json={"username": "new.analyst", "password": "long-password", "role": "investigator"})
    moved = client.post(f"/v1/admin/cases/{report['analysis_id']}/reassign", headers=headers, json={"username": "new.analyst"})
    assert moved.status_code == 200 and moved.json()["owner"] == "new.analyst"
    cases = client.get("/v1/admin/cases", headers=headers).json()
    assert cases[0]["owner"] == "new.analyst" and cases[0]["finding_count"] >= cases[0]["reviewed_count"]
    with sqlite3.connect(settings.report_db_path) as connection:
        owner = connection.execute("SELECT owner FROM reports WHERE report_id=?", (report["report_id"],)).fetchone()[0]
    assert owner == "new.analyst"
    assert client.get(f"/v1/analyses/{report['analysis_id']}", headers=login("new.analyst", "long-password")).status_code == 200
    assert client.post(f"/v1/admin/cases/{report['analysis_id']}/reassign", headers=headers, json={"username": "nobody"}).status_code == 404
    assert client.post(f"/v1/admin/cases/{report['analysis_id']}/reassign", headers=headers, json={"username": "new.analyst"}).status_code == 409


def test_detector_summary_and_assistant_usage():
    analyze(login("dps.employee", "analyst-pass"))
    now = datetime.now(timezone.utc)
    with session_scope() as session:
        for tokens in (100, 300):
            session.add(AssistantUsage(id=str(uuid4()), user_id="dps.employee", analysis_id="a", provider="bedrock",
                                       input_tokens=tokens, output_tokens=10, created_at=now))
    headers = admin_headers()
    detectors = client.get("/v1/admin/detectors", headers=headers).json()
    assert detectors and all(row["runs"] >= 1 for row in detectors)
    assert all(row["disagreement_rate"] is None for row in detectors)
    assistant = client.get("/v1/admin/assistant?days=7", headers=headers).json()
    assert len(assistant["daily"]) == 7 and assistant["daily"][-1]["tokens"] == 420
    assert assistant["people"][0] == {**assistant["people"][0], "username": "dps.employee", "messages": 2, "tokens": 420}


def test_audit_filters_pages_and_exports_csv_safely():
    analyst = login("dps.employee", "analyst-pass")
    analyze(analyst)
    analyze(analyst)
    headers = admin_headers()
    page = client.get("/v1/admin/audit?action=MEDIA_UPLOADED&limit=1", headers=headers).json()
    assert page["total"] == 2 and len(page["events"]) == 1
    assert page["events"][0]["analysis_title"] == "clip.wav"
    later = client.get("/v1/admin/audit?action=MEDIA_UPLOADED&limit=1&offset=1", headers=headers).json()
    assert later["events"][0]["id"] != page["events"][0]["id"]
    future = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
    assert client.get("/v1/admin/audit", headers=headers, params={"since": future}).json()["total"] == 0
    exported = client.get("/v1/admin/audit.csv?action=MEDIA_UPLOADED", headers=headers)
    assert exported.headers["content-type"].startswith("text/csv")
    lines = exported.text.strip().splitlines()
    assert lines[0].startswith("timestamp_utc,actor,action") and len(lines) == 3


def test_csv_cells_cannot_start_formulas():
    from deeptrace.workflow.admin import _csv_safe
    assert _csv_safe("=HYPERLINK(1)") == "'=HYPERLINK(1)"
    assert _csv_safe("clip.wav") == "clip.wav"


def test_cognito_people_merge_groups_and_report_missing_permissions(monkeypatch):
    monkeypatch.setattr(settings, "auth_mode", "cognito")
    monkeypatch.setattr(settings, "cognito_user_pool_id", "us-east-1_Pool")
    monkeypatch.setattr(settings, "aws_region", "us-east-1")

    class Denied(Exception):
        response = {"Error": {"Code": "AccessDeniedException", "Message": "nope"}}

    class Client:
        def list_users(self, **_):
            return {"Users": [
                {"Username": "alice", "Enabled": True, "UserStatus": "CONFIRMED", "Attributes": [{"Name": "email", "Value": "a@x.gov"}]},
                {"Username": "bob", "Enabled": False, "UserStatus": "CONFIRMED", "Attributes": []},
            ]}

        def list_users_in_group(self, GroupName, **_):
            return {"Users": [{"Username": "alice"}] if GroupName == "administrator" else []}

        def admin_disable_user(self, **_):
            raise Denied()

    monkeypatch.setattr(cognito_admin, "_client", lambda: Client())
    people = {person["username"]: person for person in cognito_admin.list_people()}
    assert people["alice"]["role"] == "administrator" and people["alice"]["email"] == "a@x.gov"
    assert people["bob"]["role"] == "investigator" and people["bob"]["enabled"] is False
    with pytest.raises(cognito_admin.CognitoAdminError) as error:
        cognito_admin.set_enabled("bob", False)
    assert error.value.status_code == 503 and "AdminDisableUser" in error.value.detail
