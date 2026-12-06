import pytest

from deeptrace import notifications
from deeptrace.auth import cognito_identity
from deeptrace.config import Settings, settings
from tests.test_workflow import analyze, client, isolated, login  # noqa: F401  (autouse fixture)


@pytest.fixture
def outbox(monkeypatch):
    sent: list[tuple[str, notifications.Email]] = []
    monkeypatch.setattr(settings, "email_backend", "log")
    monkeypatch.setattr(settings, "app_url", "https://deeptrace.example.gov")
    monkeypatch.setattr(settings, "email_addresses", {
        "dps.employee": "investigator@example.gov", "dps.admin": "admin@example.gov",
    })
    monkeypatch.setattr(notifications, "send_email", lambda *message: sent.append(message))
    return sent


def test_creating_a_report_sends_no_email_since_no_one_reviews_it(outbox):
    analyst = login("dps.employee", "analyst-pass")
    analysis_id = analyze(analyst)["analysis_id"]
    assert client.post(f"/v1/analyses/{analysis_id}/report/create", headers=analyst).status_code == 200
    assert client.post(f"/v1/analyses/{analysis_id}/report/reopen", headers=analyst).status_code == 200
    assert outbox == []


def test_comment_mentions_skip_the_author_and_unknown_addresses_with_only_a_case_link(outbox):
    analyst = login("dps.employee", "analyst-pass")
    analysis_id = analyze(analyst)["analysis_id"]
    response = client.post(f"/v1/analyses/{analysis_id}/comments", headers=analyst,
        json={"body": "@dps.employee @dps.admin @nobody check 0:04"})
    assert response.status_code == 200
    assert [(to, email.subject) for to, email in outbox] == [("admin@example.gov", "dps.employee mentioned you in DeepTrace")]
    email = outbox[0][1]
    for body in (email.text, email.html):
        assert f"https://deeptrace.example.gov/analyses/{analysis_id}/" in body
        assert "clip.wav" not in body and "check 0:04" not in body


def test_emails_have_a_branded_html_version_that_escapes_names(monkeypatch):
    monkeypatch.setattr(settings, "app_url", "https://deeptrace.example.gov/")
    email = notifications.mentioned("<b>eve</b>", "abc123")
    assert 'src="https://deeptrace.example.gov/deeptrace-icon.png"' in email.html
    assert 'href="https://deeptrace.example.gov/analyses/abc123/"' in email.html
    assert "<b>eve</b>" not in email.html and "&lt;b&gt;eve&lt;/b&gt;" in email.html
    assert "Open the case: https://deeptrace.example.gov/analyses/abc123/" in email.text


def test_without_a_site_url_emails_have_no_logo_or_button(monkeypatch):
    monkeypatch.setattr(settings, "app_url", None)
    monkeypatch.setattr(settings, "frontend_origins", [])
    email = notifications.analysis_failed()
    assert "<img" not in email.html and "<a " not in email.html
    assert "Upload again:" not in email.text


def test_ses_sends_text_and_html(monkeypatch):
    calls = []
    class FakeSes:
        def send_email(self, **kwargs):
            calls.append(kwargs)
    monkeypatch.setattr(settings, "email_backend", "ses")
    monkeypatch.setattr(settings, "email_from", "DeepTrace <no-reply@example.gov>")
    monkeypatch.setattr(notifications, "_ses_client", lambda: FakeSes())
    email = notifications.analysis_ready("abc123")
    notifications.send_email("a@example.gov", email)
    body = calls[0]["Content"]["Simple"]["Body"]
    assert body["Text"]["Data"] == email.text and body["Html"]["Data"] == email.html


def test_rejected_actions_send_nothing(outbox):
    analyst = login("dps.employee", "analyst-pass")
    analysis_id = analyze(analyst)["analysis_id"]
    assert client.post(f"/v1/analyses/{analysis_id}/report/reopen", headers=analyst).status_code == 409
    assert outbox == []


def test_notifications_are_off_by_default(monkeypatch):
    sent = []
    monkeypatch.setattr(notifications, "send_email", lambda *message: sent.append(message))
    analyst = login("dps.employee", "analyst-pass")
    analysis_id = analyze(analyst)["analysis_id"]
    client.post(f"/v1/analyses/{analysis_id}/comments", headers=analyst, json={"body": "@dps.admin look"})
    assert sent == []


def test_delivery_failures_are_logged_not_raised(outbox, monkeypatch):
    def broken(*_):
        raise RuntimeError("SES throttled")
    monkeypatch.setattr(notifications, "send_email", broken)
    analyst = login("dps.employee", "analyst-pass")
    analysis_id = analyze(analyst)["analysis_id"]
    response = client.post(f"/v1/analyses/{analysis_id}/comments", headers=analyst, json={"body": "@dps.admin look"})
    assert response.status_code == 200


class FakeCognito:
    class exceptions:
        class UserNotFoundException(Exception):
            pass

    users = {
        "jsmith": {"Enabled": True, "UserAttributes": [
            {"Name": "email", "Value": "jsmith@example.gov"}, {"Name": "email_verified", "Value": "true"}]},
        "unverified": {"Enabled": True, "UserAttributes": [
            {"Name": "email", "Value": "x@example.gov"}, {"Name": "email_verified", "Value": "false"}]},
    }

    def admin_get_user(self, UserPoolId, Username):
        if Username not in self.users:
            raise self.exceptions.UserNotFoundException()
        return self.users[Username]

    def get_paginator(self, name):
        assert name == "list_users_in_group"
        class Pages:
            def paginate(self, UserPoolId, GroupName):
                return [{"Users": [{"Username": "jsmith", "Enabled": True}, {"Username": "gone", "Enabled": False}]}]
        return Pages()


def test_cognito_addresses_and_groups(monkeypatch):
    monkeypatch.setattr(settings, "auth_mode", "cognito")
    monkeypatch.setattr(settings, "cognito_user_pool_id", "us-east-1_pool")
    monkeypatch.setattr(settings, "email_addresses", {})
    monkeypatch.setattr(notifications, "_cognito_client", lambda: FakeCognito())
    monkeypatch.setattr(notifications, "_addresses", {})
    assert notifications.email_for("jsmith") == "jsmith@example.gov"
    assert notifications.email_for("unverified") is None
    assert notifications.email_for("missing") is None
    sent = []
    monkeypatch.setattr(notifications, "send_email", lambda *message: sent.append(message))
    notifications.deliver(notifications.Notice(notifications.Email("s", "b", "<p>b</p>"), groups=("administrator",), exclude="someone"))
    assert [to for to, *_ in sent] == ["jsmith@example.gov"]


def test_cognito_role_comes_from_groups_and_identity_is_the_username():
    claims = {"sub": "4f1c-uuid", "username": "jsmith", "cognito:groups": ["investigator", "administrator"], "role": "x"}
    user = cognito_identity(claims)
    assert user["sub"] == "jsmith" and user["cognito_sub"] == "4f1c-uuid"
    assert user["role"] == "administrator"  # a "role" claim in the token is ignored
    # Retired groups no longer grant a role: such users sign in as investigators.
    assert cognito_identity({"sub": "u", "username": "old", "cognito:groups": ["supervisor"]})["role"] == "analyst"
    assert cognito_identity({"sub": "u", "username": "new.user"})["role"] == "analyst"


def test_ses_requires_a_sender():
    with pytest.raises(ValueError, match="EMAIL_FROM"):
        Settings(_env_file=None, email_backend="ses")
