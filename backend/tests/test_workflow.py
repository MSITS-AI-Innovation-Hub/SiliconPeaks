import io
import wave

import pytest
from fastapi.testclient import TestClient

from deeptrace.config import settings
from deeptrace.main import app
from deeptrace.ml.attribution import grad_cam
from deeptrace.ml.evaluation import auc, brier_score, confusion, equal_error_rate, fit_temperature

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


def wav() -> bytes:
    output = io.BytesIO()
    with wave.open(output, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(8000)
        handle.writeframes(b"\x00\x00" * 800)
    return output.getvalue()


def login(username: str, password: str) -> dict:
    response = client.post("/v1/auth/login", json={"username": username, "password": password})
    assert response.status_code == 200
    token = response.json()["access_token"]
    return {"Authorization": f"Bearer {token}"}


def analyze(headers: dict) -> dict:
    response = client.post("/v1/analyze", headers=headers, files={"file": ("clip.wav", wav(), "audio/wav")})
    assert response.status_code == 200
    return response.json()


def test_screening_opens_an_analysis_without_calling_the_score_a_probability():
    headers = login("dps.employee", "analyst-pass")
    report = analyze(headers)
    detail = client.get(f"/v1/analyses/{report['analysis_id']}", headers=headers)
    assert detail.status_code == 200
    body = detail.json()
    assert body["status"] == "AI_SCREENING_COMPLETE"
    assert body["limitation"].startswith("DeepTrace provides automated screening assistance.")
    assert body["model_runs"][0]["calibrated_probability"] is None
    assert "probability" not in body["model_runs"][0]["model_name"].lower()


def test_dispositions_are_append_only_and_hidden_from_other_investigators(monkeypatch):
    from deeptrace.analyzers.audio import AASISTAudioAnalyzer
    from deeptrace.schemas import ComponentResult, ModelSample

    def infer(self, path, metadata):
        return ComponentResult(
            component="audio", status="functional", model_name=self.model_name, model_version="test",
            synthetic_confidence=0.81, samples=[ModelSample(
                start_time=1.2, end_time=2.4, raw_score=0.81, predicted_class="possible_manipulation", score_scope="file",
            )],
        )

    monkeypatch.setattr(AASISTAudioAnalyzer, "analyze", infer)
    analyst = login("dps.employee", "analyst-pass")
    admin = login("dps.admin", "admin-pass")
    client.post("/v1/users", headers=admin, json={"username": "other.officer", "password": "long-enough",
        "role": "investigator", "display_name": "Other"})
    other = login("other.officer", "long-enough")
    report = analyze(analyst)
    analysis_id = report["analysis_id"]
    assert client.get(f"/v1/analyses/{analysis_id}", headers=other).status_code == 404
    finding_id = client.get(f"/v1/analyses/{analysis_id}", headers=analyst).json()["findings"][0]["id"]
    first = client.post(
        f"/v1/analyses/{analysis_id}/findings/{finding_id}/reviews", headers=analyst,
        json={"disposition": "uncertain", "comment": "Compression may explain this."},
    )
    assert first.status_code == 200
    second = client.post(
        f"/v1/analyses/{analysis_id}/findings/{finding_id}/reviews", headers=analyst,
        json={"disposition": "needs_expert_review", "comment": "Please review the segment."},
    )
    assert second.status_code == 200
    reviews = second.json()["reviews"]
    assert reviews[0]["previous_value"] is None
    assert reviews[1]["previous_value"] == "uncertain"
    assert reviews[1]["new_value"] == "needs_expert_review"
    # A disposition is a note on the finding; there is no escalation step, so the case stays in screening.
    assert client.get(f"/v1/analyses/{analysis_id}", headers=analyst).json()["status"] == "AI_SCREENING_COMPLETE"
    assert client.post(f"/v1/analyses/{analysis_id}/report/create", headers=other).status_code == 404
    assert client.post(f"/v1/analyses/{analysis_id}/report/create", headers=admin).status_code == 403
    assert client.get(f"/v1/analyses/{analysis_id}", headers=admin).status_code == 200


ADMIN_KEYS = ["examining_organization", "agency_case_number", "requesting_organization", "request_date", "request_authority"]


def test_investigator_records_administrative_facts_even_on_reports_drafted_before_them():
    from sqlalchemy import select
    from sqlalchemy.orm.attributes import flag_modified
    from deeptrace.db.models import Report
    from deeptrace.db.session import session_scope

    analyst = login("dps.employee", "analyst-pass")
    analysis_id = analyze(analyst)["analysis_id"]
    draft = client.get(f"/v1/analyses/{analysis_id}/report", headers=analyst).json()
    # New drafts carry the administrative sections, empty and owned by the investigator.
    assert all(draft["current"][key] == {"text": "", "origin": "human"} for key in ADMIN_KEYS)

    # A report drafted before these sections existed has none of them.
    with session_scope() as session:
        row = session.scalars(select(Report).where(Report.analysis_id == analysis_id)).one()
        for column in ("ai_original", "current_body"):
            body = {key: value for key, value in getattr(row, column).items() if key not in ADMIN_KEYS}
            setattr(row, column, body)
            flag_modified(row, column)
    diff = client.get(f"/v1/analyses/{analysis_id}/report/diff", headers=analyst)
    assert diff.status_code == 200
    assert {item["section"] for item in diff.json()} >= set(ADMIN_KEYS)

    saved = client.put(f"/v1/analyses/{analysis_id}/report", headers=analyst, json={"sections": {
        "agency_case_number": {"text": "DPS-2026-0142", "origin": "human"},
        "request_authority": {"text": "Investigator request under case DPS-2026-0142", "origin": "human"},
    }})
    assert saved.status_code == 200
    current = saved.json()["current"]
    assert current["agency_case_number"] == {"text": "DPS-2026-0142", "origin": "human"}
    assert current["request_authority"]["text"].startswith("Investigator request")
    assert current["examining_organization"] == {"text": "", "origin": "human"}
    # Sections not sent keep their text.
    assert current["limitations"]["text"] == draft["current"]["limitations"]["text"]


def test_report_edits_keep_the_ai_original():
    analyst = login("dps.employee", "analyst-pass")
    analysis_id = analyze(analyst)["analysis_id"]
    current = client.get(f"/v1/analyses/{analysis_id}/report", headers=analyst).json()
    original = current["ai_original"]["investigator_assessment"]["text"]
    sections = current["current"]
    sections["investigator_assessment"] = {"text": "I do not treat the score as proof.", "origin": "human"}
    saved = client.put(f"/v1/analyses/{analysis_id}/report", headers=analyst, json={"sections": sections})
    assert saved.status_code == 200
    body = saved.json()
    assert body["ai_original"]["investigator_assessment"]["text"] == original
    assert body["current"]["investigator_assessment"]["origin"] == "human"
    diff = client.get(f"/v1/analyses/{analysis_id}/report/diff", headers=analyst).json()
    assessment = next(item for item in diff if item["section"] == "investigator_assessment")
    assert assessment["changed"] is True
    assert client.get("/v1/queue", headers=analyst).json()[0]["id"] == analysis_id
    created = client.post(f"/v1/analyses/{analysis_id}/report/create", headers=analyst)
    assert created.status_code == 200
    assert created.json()["status"] == "FINALIZED"
    # The investigator creates the report directly: it is listed under Reports, with its case, and leaves the queue.
    legacy_id = created.json()["legacy_report_id"]
    published = client.get("/v1/reports", headers=analyst).json()
    assert [(item["report_id"], item["workflow_status"], item["analysis_id"]) for item in published] == [
        (legacy_id, "reviewed", analysis_id)]
    assert client.get("/v1/queue", headers=analyst).json() == []
    locked = client.put(f"/v1/analyses/{analysis_id}/report", headers=analyst, json={"sections": sections})
    assert locked.status_code == 409
    assert client.post(f"/v1/analyses/{analysis_id}/report/create", headers=analyst).status_code == 409
    # Recreating reopens the case for edits and takes the report off the list until it is created again.
    reopened = client.post(f"/v1/analyses/{analysis_id}/report/reopen", headers=analyst)
    assert reopened.status_code == 200 and reopened.json()["status"] == "AI_SCREENING_COMPLETE"
    assert client.get("/v1/reports", headers=analyst).json() == []
    assert client.post(f"/v1/analyses/{analysis_id}/report/reopen", headers=analyst).status_code == 409
    sections["investigator_assessment"] = {"text": "Revised after a second look.", "origin": "human"}
    assert client.put(f"/v1/analyses/{analysis_id}/report", headers=analyst, json={"sections": sections}).status_code == 200
    assert client.post(f"/v1/analyses/{analysis_id}/report/create", headers=analyst).status_code == 200
    assert [item["report_id"] for item in client.get("/v1/reports", headers=analyst).json()] == [legacy_id]
    actions = [event["action"] for event in client.get(f"/v1/audit?analysis_id={analysis_id}", headers=analyst).json()]
    assert actions.count("REPORT_CREATED") == 2 and "REPORT_REOPENED" in actions


def test_retired_roles_and_review_statuses_fold_into_the_two_role_workflow(tmp_path):
    from uuid import uuid4
    from sqlalchemy import select
    from deeptrace.db.models import Analysis, Report, Role, User
    from deeptrace.db.session import init_db, reset_engine, session_scope
    analyst = login("dps.employee", "analyst-pass")
    analysis_id = analyze(analyst)["analysis_id"]
    with session_scope() as session:
        session.add(Role(name="supervisor", description="old"))
        session.flush()
        session.add(User(id=str(uuid4()), username="old.supervisor", role_name="supervisor"))
        session.get(Analysis, analysis_id).status = "SUPERVISOR_REVIEW"
    reset_engine()
    init_db()
    with session_scope() as session:
        assert set(session.scalars(select(Role.name))) == {"investigator", "administrator"}
        assert session.scalar(select(User.role_name).where(User.username == "old.supervisor")) == "investigator"
        assert session.get(Analysis, analysis_id).status == "AI_SCREENING_COMPLETE"
        assert session.scalar(select(Report.status).where(Report.analysis_id == analysis_id)) == "draft"


def test_assistant_cites_findings_and_does_not_declare_a_deepfake(monkeypatch):
    from deeptrace.analyzers.audio import AASISTAudioAnalyzer
    from deeptrace.schemas import ComponentResult, ModelSample

    def infer(self, path, metadata):
        return ComponentResult(
            component="audio", status="functional", model_name="AASIST", model_version="test",
            synthetic_confidence=0.77, samples=[ModelSample(
                start_time=0, end_time=1, raw_score=0.77, predicted_class="possible_manipulation",
            )],
        )

    monkeypatch.setattr(AASISTAudioAnalyzer, "analyze", infer)
    headers = login("dps.employee", "analyst-pass")
    analysis_id = analyze(headers)["analysis_id"]
    answer = client.post(
        f"/v1/analyses/{analysis_id}/assistant", headers=headers,
        json={"question": "Summarize the AI findings."},
    ).json()
    assert answer["citations"]
    assert "possible manipulation signal" in answer["answer"]
    assert "Deepfake confirmed" not in answer["answer"]
    refused = client.post(
        f"/v1/analyses/{analysis_id}/assistant", headers=headers,
        json={"question": "Is this fake?"},
    ).json()
    assert "cannot establish" in refused["answer"]


def test_bedrock_assistant_caches_the_video_timeline_and_deletes_it_with_the_report(monkeypatch, tmp_path):
    from sqlalchemy import select, update

    from deeptrace.db.models import MediaFile, MediaObservation
    from deeptrace.db.session import session_scope

    calls: list[str] = []

    class FakeBedrock:
        def converse(self, **kwargs):
            calls.append(kwargs["modelId"])
            reply = '{"segments": [{"start": 0, "end": 1, "scene": "office"}]}' if kwargs["modelId"] == "nova" else "The timeline shows an office."
            return {"output": {"message": {"role": "assistant", "content": [{"text": reply}]}}, "stopReason": "end_turn"}

    monkeypatch.setattr(settings, "assistant_provider", "bedrock")
    monkeypatch.setattr(settings, "bedrock_answer_model", "haiku")
    monkeypatch.setattr(settings, "bedrock_video_model", "nova")
    monkeypatch.setattr("deeptrace.ml.bedrock_assistant.bedrock_client", lambda region: FakeBedrock())
    headers = login("dps.employee", "analyst-pass")
    report = analyze(headers)
    analysis_id = report["analysis_id"]
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"not-a-real-video")
    with session_scope() as session:  # the test upload is audio; point the case at a video file
        session.execute(update(MediaFile).where(MediaFile.analysis_id == analysis_id).values(
            storage_key=str(clip), content_type="video/mp4"))

    for _ in range(2):
        answer = client.post(f"/v1/analyses/{analysis_id}/assistant", headers=headers, json={"question": "What is shown?"})
        assert answer.status_code == 200
        assert answer.json()["provider"] == "bedrock"
    assert calls == ["nova", "haiku", "haiku"]
    with session_scope() as session:
        assert session.scalar(select(MediaObservation.model_id).where(MediaObservation.analysis_id == analysis_id)) == "nova"

    assert client.delete(f"/v1/reports/{report['report_id']}", headers=headers).status_code == 204
    with session_scope() as session:
        assert session.scalar(select(MediaObservation).where(MediaObservation.analysis_id == analysis_id)) is None


def _metered_bedrock(monkeypatch, tokens=(100, 20)):
    class FakeBedrock:
        def converse(self, **kwargs):
            return {"output": {"message": {"role": "assistant", "content": [{"text": "The record lists one finding."}]}},
                    "stopReason": "end_turn", "usage": {"inputTokens": tokens[0], "outputTokens": tokens[1]}}

    monkeypatch.setattr(settings, "assistant_provider", "bedrock")
    monkeypatch.setattr("deeptrace.ml.bedrock_assistant.bedrock_client", lambda region: FakeBedrock())


def test_assistant_caps_each_user_by_messages_and_reports_usage(monkeypatch):
    _metered_bedrock(monkeypatch)
    monkeypatch.setattr(settings, "assistant_daily_messages", 2)
    monkeypatch.setattr(settings, "assistant_daily_tokens", 0)
    monkeypatch.setattr(settings, "assistant_messages_per_minute", 0)
    headers = login("dps.employee", "analyst-pass")
    analysis_id = analyze(headers)["analysis_id"]
    ask = lambda: client.post(f"/v1/analyses/{analysis_id}/assistant", headers=headers, json={"question": "Summarize."})

    first = ask().json()
    assert first["usage"] == {"limited": True, "exhausted": False, "percent_used": 50, "messages_used": 1, "messages_limit": 2,
                              "tokens_used": 120, "tokens_limit": None, "resets_at": None}
    second = ask().json()["usage"]
    assert second["exhausted"] and second["resets_at"]
    blocked = ask()
    assert blocked.status_code == 429
    assert client.get("/v1/assistant/usage", headers=headers).json()["messages_used"] == 2


def test_assistant_caps_tokens_and_bursts_and_skips_free_answers(monkeypatch):
    _metered_bedrock(monkeypatch, tokens=(300, 0))
    monkeypatch.setattr(settings, "assistant_daily_messages", 0)
    monkeypatch.setattr(settings, "assistant_daily_tokens", 500)
    monkeypatch.setattr(settings, "assistant_messages_per_minute", 5)
    headers = login("dps.employee", "analyst-pass")
    analysis_id = analyze(headers)["analysis_id"]
    ask = lambda: client.post(f"/v1/analyses/{analysis_id}/assistant", headers=headers, json={"question": "Summarize."})
    assert ask().status_code == 200
    assert ask().json()["usage"]["percent_used"] == 100
    assert ask().status_code == 429

    monkeypatch.setattr(settings, "assistant_daily_tokens", 0)
    monkeypatch.setattr(settings, "assistant_messages_per_minute", 2)
    burst = ask()
    assert burst.status_code == 429 and "minute" in burst.json()["detail"]

    # The rules assistant is free: no caps, no usage block.
    monkeypatch.setattr(settings, "assistant_provider", "rules")
    free = ask().json()
    assert free["usage"] is None
    assert client.get("/v1/assistant/usage", headers=headers).json()["limited"] is False


def test_assistant_does_not_charge_for_a_model_outage(monkeypatch):
    class DownBedrock:
        def converse(self, **kwargs):
            raise RuntimeError("throttled")

    monkeypatch.setattr(settings, "assistant_provider", "bedrock")
    monkeypatch.setattr(settings, "assistant_daily_messages", 1)
    monkeypatch.setattr("deeptrace.ml.bedrock_assistant.bedrock_client", lambda region: DownBedrock())
    headers = login("dps.employee", "analyst-pass")
    analysis_id = analyze(headers)["analysis_id"]
    for _ in range(2):
        answer = client.post(f"/v1/analyses/{analysis_id}/assistant", headers=headers, json={"question": "Summarize."})
        assert answer.status_code == 200
        assert answer.json()["usage"]["messages_used"] == 0


def test_s3_backend_keeps_media_in_the_bucket_through_playback_and_delete(monkeypatch, tmp_path):
    import shutil

    from deeptrace import storage

    bucket = tmp_path / "bucket"

    class FakeS3:
        def upload_file(self, source, name, key):
            (bucket / name / key).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, bucket / name / key)

        def download_file(self, name, key, target):
            shutil.copy2(bucket / name / key, target)

        def delete_object(self, Bucket, Key):
            (bucket / Bucket / Key).unlink()

    monkeypatch.setattr(storage, "_s3_client", lambda: FakeS3())
    monkeypatch.setattr(settings, "storage_backend", "s3")
    monkeypatch.setattr(settings, "s3_bucket", "case-media")
    headers = login("dps.employee", "analyst-pass")
    report = analyze(headers)
    from sqlalchemy import select
    from deeptrace.db.models import User
    from deeptrace.db.session import session_scope
    with session_scope() as session:
        owner_id = session.scalar(select(User.id).where(User.username == "dps.employee"))
    stored = bucket / "case-media/deeptrace/media" / owner_id / report["report_id"] / "clip.wav"
    assert stored.is_file()  # grouped by the uploader's users.id

    shutil.rmtree(settings.report_media_dir / "s3-cache")  # simulate a fresh host: playback re-downloads
    for url in (f"/v1/analyses/{report['analysis_id']}/media", f"/v1/reports/{report['report_id']}/media"):
        media = client.get(url, headers=headers)
        assert media.status_code == 200
        assert media.content == stored.read_bytes()

    assert client.delete(f"/v1/reports/{report['report_id']}", headers=headers).status_code == 204
    assert not stored.exists()


def test_admin_creates_a_directory_user_and_audit_is_not_writable():
    admin = login("dps.admin", "admin-pass")
    created = client.post("/v1/users", headers=admin, json={
        "username": "case.officer", "password": "long-enough", "role": "investigator", "display_name": "Case Officer",
    })
    assert created.status_code == 200
    denied = client.get("/v1/users", headers=login("dps.employee", "analyst-pass"))
    assert denied.status_code == 403
    officer = login("case.officer", "long-enough")
    assert client.get("/v1/dashboard", headers=officer).status_code == 200
    audit = client.get("/v1/audit", headers=admin)
    assert audit.status_code == 200
    assert client.put("/v1/audit", headers=admin, json={"action": "delete"}).status_code == 405


def test_gradcam_and_auc_are_computable_without_being_applied_as_confidence():
    heatmap = grad_cam([[[0, 1], [0, 0]], [[1, 0], [0, 0]]], [[[0, 1], [0, 0]], [[0, 0], [0, 0]]])
    assert heatmap[0][1] == 1
    assert auc([0, 0, 1, 1], [0.1, 0.2, 0.8, 0.9]) == 1
    assert confusion([1, 0], [0.2, 0.9], 0.5) == {"tp": 0, "fp": 1, "tn": 0, "fn": 1}
    assert equal_error_rate([0, 1], [0.1, 0.9]) == 0
    assert brier_score([1, 0], [1, 0]) == 0
    fitted = fit_temperature([2, -2], [1, 0], dataset_version="fixture", preprocessing_version="v1")
    assert fitted.temperature > 0
    assert fitted.apply(0) == 0.5


def test_report_groups_window_findings_without_internal_ids():
    from types import SimpleNamespace

    from deeptrace.workflow.service import _finding_runs, _numbers

    def finding(start: float, model: str, score: float):
        return SimpleNamespace(
            id=f"uuid-{model}-{start}", start_time=start, end_time=start + 1, modality="video",
            model_name=model, raw_score=score, threshold=0.5,
        )

    scene = [finding(float(second), "Community Forensics ViT-S/384", 0.99) for second in range(10)]
    runs = _finding_runs([*scene, finding(9.0, "DeepfakeBench EfficientNet-B4", 0.55)])
    assert [(run["model"], run["numbers"], run["start"], run["end"]) for run in runs] == [
        ("Community Forensics ViT-S/384", list(range(1, 11)), 0.0, 10.0),
        ("DeepfakeBench EfficientNet-B4", [11], 9.0, 10.0),
    ]
    assert _numbers([1, 2, 3, 4, 6]) == "Findings 1–4, 6"
    assert _numbers([1, 2, 3]) == "Findings 1–3"
    assert _numbers([10]) == "Finding 10"


def test_model_settings_include_all_three_detectors_and_selected_commands(monkeypatch):
    headers = login('dps.employee', 'analyst-pass')
    monkeypatch.setattr(settings, 'video_model', 'efficientnetb4')
    monkeypatch.setattr(settings, 'efficientnet_command', None)
    monkeypatch.setattr(settings, 'effort_command', 'other-face-command')
    monkeypatch.setattr(settings, 'audio_model', 'aasist')
    monkeypatch.setattr(settings, 'aasist_command', None)
    monkeypatch.setattr(settings, 'nes2net_command', 'other-audio-command')
    monkeypatch.setattr(settings, 'scene_command', 'whole-frame-command')
    response = client.get('/v1/settings/models', headers=headers)
    assert response.status_code == 200
    body = response.json()
    assert body['scene_model'] == 'community_forensics'
    assert body['scene_configured'] is True
    assert body['video_configured'] is False
    assert body['audio_configured'] is False
    assert 'aasist_full-v2' in body['calibration_version'] and 'efficientnet_b4-v2' in body['calibration_version']
    monkeypatch.setattr(settings, 'calibration_dir', '')
    assert client.get('/v1/settings/models', headers=headers).json()['calibration_version'] is None
    monkeypatch.setattr(settings, 'video_model', 'effort')
    monkeypatch.setattr(settings, 'audio_model', 'nes2net')
    monkeypatch.setattr(settings, 'scene_command', None)
    body = client.get('/v1/settings/models', headers=headers).json()
    assert body['video_configured'] is True
    assert body['audio_configured'] is True
    assert body['scene_configured'] is False


def test_model_runs_expose_every_sample_score_for_the_workbench_timeline():
    from deeptrace.workflow.service import _samples_out

    stored = [
        {"start_time": 2.0, "end_time": None, "raw_score": 0.1, "raw_logits": [1.0, 2.0]},
        {"start_time": 1.0, "end_time": 1.5, "raw_score": 0.9},
        {"start_time": "bad", "raw_score": 0.4},
        {"start_time": 3.0},
    ]
    assert _samples_out(stored) == [
        {"start_time": 1.0, "end_time": 1.5, "raw_score": 0.9},
        {"start_time": 2.0, "end_time": None, "raw_score": 0.1},
    ]
    assert _samples_out(None) == []

    headers = login("dps.employee", "analyst-pass")
    report = analyze(headers)
    run = client.get(f"/v1/analyses/{report['analysis_id']}", headers=headers).json()["model_runs"][0]
    assert isinstance(run["samples"], list)
    assert "detector_id" in run and "task" in run


def test_score_explanation_endpoint_refuses_unknown_and_incomplete_runs():
    headers = login("dps.employee", "analyst-pass")
    report = analyze(headers)
    analysis_id = report["analysis_id"]
    run = client.get(f"/v1/analyses/{analysis_id}", headers=headers).json()["model_runs"][0]
    missing = client.post(f"/v1/analyses/{analysis_id}/model-runs/nope/explain", headers=headers, json={})
    assert missing.status_code == 404
    # AASIST is unconfigured in these tests, so its run never produced a score.
    refused = client.post(f"/v1/analyses/{analysis_id}/model-runs/{run['id']}/explain", headers=headers, json={})
    assert refused.status_code == 409
    negative = client.post(f"/v1/analyses/{analysis_id}/model-runs/{run['id']}/explain", headers=headers,
                           json={"time_seconds": -1})
    assert negative.status_code == 422
    anonymous = client.post(f"/v1/analyses/{analysis_id}/model-runs/{run['id']}/explain", json={})
    assert anonymous.status_code == 401


def test_owner_deletes_case_from_workspace():
    headers = login("dps.employee", "analyst-pass")
    report = analyze(headers)
    analysis_id = report["analysis_id"]
    assert any(item["id"] == analysis_id for item in client.get("/v1/queue", headers=headers).json())

    assert client.delete(f"/v1/analyses/{analysis_id}", headers=headers).status_code == 204
    assert all(item["id"] != analysis_id for item in client.get("/v1/queue", headers=headers).json())
    assert client.get(f"/v1/analyses/{analysis_id}", headers=headers).status_code == 404
    assert client.delete(f"/v1/analyses/{analysis_id}", headers=headers).status_code == 404


def test_assistant_knows_detectors_media_and_the_player_position(monkeypatch):
    from deeptrace.analyzers.audio import AASISTAudioAnalyzer
    from deeptrace.schemas import ComponentResult, ModelSample

    def infer(self, path, metadata):
        return ComponentResult(component="audio", status="functional", model_name="AASIST", model_version="test",
            raw_score=0.066, synthetic_confidence=0.066, threshold=0.97, num_samples=3, timestamps_seconds=[],
            samples=[ModelSample(start_time=n, end_time=n + 1, raw_score=0.066, predicted_class="no_elevated_signal") for n in range(3)])
    monkeypatch.setattr(AASISTAudioAnalyzer, "analyze", infer)
    monkeypatch.setattr(settings, "aasist_command", "fake")
    headers = login("dps.employee", "analyst-pass")
    analysis_id = analyze(headers)["analysis_id"]
    response = client.post(f"/v1/analyses/{analysis_id}/assistant", headers=headers,
        json={"question": "Why was this frame not flagged?", "media_time": 4.25})
    assert response.status_code == 200
    answer = response.json()["answer"]
    assert "AASIST" in answer and "Synthetic or spoofed speech" in answer
    assert "model score 0.066, threshold " in answer and "rule not met" in answer and "0 of 3 samples" in answer
    assert "audio track" in answer and "You are at 4.25 s" in answer
    bad = client.post(f"/v1/analyses/{analysis_id}/assistant", headers=headers, json={"question": "x", "media_time": -1})
    assert bad.status_code == 422


def test_assistant_prompt_explains_vocoder_check_and_audio_limits():
    from types import SimpleNamespace
    from deeptrace.ml.assistant_context import context_lines, detector_purpose, detector_summary, media_facts

    assert "vocoder-artifact detector" in detector_purpose("ASVspoof DF LFCC-LCNN")
    assert detector_purpose("Something new") == "Purpose not recorded for this detector."
    run = SimpleNamespace(model_name="ASVspoof DF LFCC-LCNN", modality="audio", status="functional", raw_score=0.162,
        threshold=0.999, sample_scores=[{"start_time": 0, "raw_score": 0.1}, {"start_time": 4, "raw_score": 0.2}])
    media = SimpleNamespace(media_kind="video", duration_seconds=10.0)
    lines = "\n".join(context_lines({"detectors": [detector_summary(run)], "media": media_facts(media, [run]), "media_time": 4.0}))
    assert "Recording: video, 10.0 s long. It has an audio track" in lines
    assert "cannot hear" in lines and "describes its own limits, not the file" in lines
    assert "LFCC-LCNN (audio). Checks: Vocoder and spectral artifacts" in lines
    assert "0 of 2 samples at or above it; rule not met, not flagged" in lines
    assert "player is at 4.00 s" in lines


def test_assistant_prompt_includes_forensic_audio_continuity_near_the_player():
    from deeptrace.ml.assistant_context import context_lines

    checks = [
        {"check_id": "audio_continuity", "title": "Audio continuity", "status": "measured",
         "findings": [{"code": "noise_floor_change", "level": "notice", "time_seconds": 5.0,
                       "text": "Background level changes abruptly at 0:05.0 (+12.3 dB)."}],
         "limitations": ["Abrupt changes also occur in genuine recordings."]},
        {"check_id": "structure", "title": "Container structure", "status": "measured", "findings": []},
    ]
    lines = "\n".join(context_lines({"forensics": checks, "media_time": 4.0}))
    assert "Forensic checks (model-free" in lines
    assert "- Audio continuity: measured. Background level changes abruptly at 0:05.0 (+12.3 dB)." in lines
    assert "- Container structure: measured, nothing noted" in lines
    assert "within 2 s of the player position: Audio continuity at 5.0 s" in lines
    far = "\n".join(context_lines({"forensics": checks, "media_time": 9.0}))
    assert "within 2 s of the player position: none." in far
    assert context_lines({"forensics": None}) == []
