from datetime import date, datetime, timedelta, timezone
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from deeptrace import notifications
from deeptrace.config import settings
from deeptrace.db.models import AssistantUsage
from deeptrace.db.session import session_scope
from deeptrace.main import app
from deeptrace.workflow import account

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


def test_preferences_default_then_merge_partial_updates_per_user():
    analyst = login("dps.employee", "analyst-pass")
    admin = login("dps.admin", "admin-pass")
    assert client.get("/v1/me/preferences", headers=analyst).json() == {
        "theme": "system", "sidebar_collapsed": False, "assistant_open": False,
        "default_media_tab": "audio", "email_notifications": True,
    }
    updated = client.patch("/v1/me/preferences", headers=analyst, json={"theme": "dark"}).json()
    assert updated["theme"] == "dark" and updated["default_media_tab"] == "audio"
    updated = client.patch("/v1/me/preferences", headers=analyst, json={"default_media_tab": "video"}).json()
    assert updated["theme"] == "dark" and updated["default_media_tab"] == "video"
    assert client.get("/v1/me/preferences", headers=admin).json()["theme"] == "system"


def test_preferences_reject_unknown_values_and_need_sign_in():
    headers = login("dps.employee", "analyst-pass")
    assert client.patch("/v1/me/preferences", headers=headers, json={"theme": "neon"}).status_code == 422
    assert client.patch("/v1/me/preferences", headers=headers, json={"default_media_tab": "pdf"}).status_code == 422
    assert client.get("/v1/me/preferences").status_code == 401


def test_stored_preferences_ignore_stale_keys_and_invalid_values():
    from deeptrace.db.models import UserPreferences
    with session_scope() as session:
        session.add(UserPreferences(username="dps.employee",
            preferences={"theme": "sepia", "sidebar_collapsed": True, "retired": 1}))
    body = client.get("/v1/me/preferences", headers=login("dps.employee", "analyst-pass")).json()
    assert body["theme"] == "system" and body["sidebar_collapsed"] is True and "retired" not in body


def test_overview_counts_my_work_and_hides_deployment_from_investigators():
    headers = login("dps.employee", "analyst-pass")
    report = analyze(headers)
    client.post(f"/v1/analyses/{report['analysis_id']}/comments", headers=headers, json={"body": "Checked the opening."})
    body = client.get("/v1/me/overview", headers=headers).json()
    assert body["username"] == "dps.employee"
    assert body["member_since"] is not None
    assert body["activity"]["open_cases"] == 1
    assert body["activity"]["comments"] == 1
    assert body["activity"]["media_files"] == 1
    assert body["activity"]["storage_bytes"] > 0
    assert body["limits"]["max_upload_mb"] == settings.max_upload_mb
    assert body["limits"]["session_minutes"] == settings.token_minutes
    assert body["deployment"] is None
    actions = [event["action"] for event in body["recent_events"]]
    assert "COMMENT_CREATED" in actions
    assert all(event["analysis_id"] == report["analysis_id"] for event in body["recent_events"])


def test_overview_for_admin_includes_deployment_and_not_other_users_work():
    analyze(login("dps.employee", "analyst-pass"))
    body = client.get("/v1/me/overview", headers=login("dps.admin", "admin-pass")).json()
    assert body["activity"]["open_cases"] == 0
    assert body["recent_events"] == []
    assert body["deployment"]["auth_mode"] == "employee"
    assert body["deployment"]["known_users"] >= 1


def test_usage_history_buckets_by_day_and_only_counts_my_questions():
    today = date(2026, 12, 1)
    noon = datetime(2026, 12, 1, 12, tzinfo=timezone.utc)
    with session_scope() as session:
        for user_id, when, tokens in [
            ("dps.employee", noon, 100), ("dps.employee", noon - timedelta(hours=1), 50),
            ("dps.employee", noon - timedelta(days=2), 30), ("someone.else", noon, 999),
            ("dps.employee", noon - timedelta(days=20), 7),
        ]:
            session.add(AssistantUsage(id=str(uuid4()), user_id=user_id, analysis_id="a", provider="bedrock",
                input_tokens=tokens, output_tokens=0, created_at=when))
        session.flush()
        history = account.usage_history(session, {"sub": "dps.employee"}, 7, today=today)
    assert [day["date"] for day in history][0] == "2026-11-25"
    assert history[-1] == {"date": "2026-12-01", "messages": 2, "tokens": 150}
    assert history[-3] == {"date": "2026-11-29", "messages": 1, "tokens": 30}
    assert sum(day["messages"] for day in history) == 3


def test_usage_endpoint_bounds_days():
    headers = login("dps.employee", "analyst-pass")
    assert len(client.get("/v1/me/usage?days=14", headers=headers).json()) == 14
    assert client.get("/v1/me/usage?days=0", headers=headers).status_code == 422
    assert client.get("/v1/me/usage?days=365", headers=headers).status_code == 422


def test_email_notifications_skip_users_who_opted_out(monkeypatch):
    sent = []
    monkeypatch.setattr(settings, "email_backend", "log")
    monkeypatch.setattr(settings, "email_addresses", {"quiet.user": "q@example.gov", "loud.user": "l@example.gov"})
    monkeypatch.setattr(notifications, "send_email", lambda address, email: sent.append(address))
    with session_scope() as session:
        account.update_preferences(session, {"sub": "quiet.user"},
            account.PreferencesUpdate(email_notifications=False))
    notifications.deliver(notifications.Notice(notifications.Email("s", "b", "<p>b</p>"), ("quiet.user", "loud.user")))
    assert sent == ["l@example.gov"]


def _wait(predicate, seconds=5.0):
    import time
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return predicate()


def test_left_behind_analysis_emails_the_owner_a_case_link(monkeypatch):
    from deeptrace import jobs
    from test_workflow import wav
    sent = []
    monkeypatch.setattr(jobs, "CLAIM_GRACE_SECONDS", 0.05)
    monkeypatch.setattr(settings, "email_backend", "log")
    monkeypatch.setattr(settings, "app_url", "https://deeptrace.example")
    monkeypatch.setattr(settings, "email_addresses", {"dps.employee": "analyst@example.gov"})
    monkeypatch.setattr(notifications, "send_email", lambda address, email: sent.append((address, email)))
    headers = login("dps.employee", "analyst-pass")
    job = client.post("/v1/analyze/jobs", headers=headers, files={"file": ("secret-name.wav", wav(), "audio/wav")}).json()
    assert _wait(lambda: len(sent) == 1)
    address, email = sent[0]
    assert address == "analyst@example.gov" and email.subject == "Your DeepTrace results are ready"
    for body in (email.text, email.html):
        assert "https://deeptrace.example/analyses/" in body
        assert "secret-name" not in body
    # The job is still there for the user to collect later.
    assert client.get(f"/v1/jobs/{job['job_id']}", headers=headers).json()["status"] == "done"


def test_no_email_when_the_page_collected_the_result(monkeypatch):
    from deeptrace import jobs
    from test_workflow import wav
    sent = []
    monkeypatch.setattr(jobs, "CLAIM_GRACE_SECONDS", 0.3)
    monkeypatch.setattr(settings, "email_backend", "log")
    monkeypatch.setattr(settings, "email_addresses", {"dps.employee": "analyst@example.gov"})
    monkeypatch.setattr(notifications, "send_email", lambda address, email: sent.append(address))
    headers = login("dps.employee", "analyst-pass")
    job = client.post("/v1/analyze/jobs", headers=headers, files={"file": ("clip.wav", wav(), "audio/wav")}).json()
    assert _wait(lambda: client.get(f"/v1/jobs/{job['job_id']}", headers=headers).json()["status"] == "done")
    import time
    time.sleep(0.5)
    assert sent == []


def test_unclaimed_failures_say_the_analysis_did_not_complete(monkeypatch):
    from deeptrace import jobs
    calls = []
    monkeypatch.setattr(jobs, "CLAIM_GRACE_SECONDS", 0.05)
    def boom():
        raise RuntimeError("x")
    jobs.submit("someone", "analyze", boom, "failed", on_unclaimed=lambda job: calls.append(job.status))
    assert _wait(lambda: calls == ["error"])
