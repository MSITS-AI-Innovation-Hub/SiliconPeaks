"""Targeted screening: tabs and questions select detectors; unselected questions are reported."""
import io
import json
import sqlite3
import wave

import pytest
from fastapi.testclient import TestClient

from deeptrace import api
from deeptrace.analyzers import review_signals
from deeptrace.analyzers.artifacts import GANArtifactAnalyzer, VocoderArtifactAnalyzer
from deeptrace.analyzers.audio import AASISTAudioAnalyzer
from deeptrace.analyzers.video import EfficientNetVideoAnalyzer, SceneVideoAnalyzer
from deeptrace.config import Settings, settings
from deeptrace.main import app
from deeptrace.schemas import AdvisoryReport, ComponentResult, MediaMetadata

client = TestClient(app)
ANALYZERS = {
    "face": EfficientNetVideoAnalyzer, "scene": SceneVideoAnalyzer, "aasist": AASISTAudioAnalyzer,
    "gan": GANArtifactAnalyzer, "vocoder": VocoderArtifactAnalyzer,
}


@pytest.fixture(autouse=True)
def isolated(monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "report_db_path", tmp_path / "deeptrace.db")
    monkeypatch.setattr(settings, "report_media_dir", tmp_path / "report-media")
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{tmp_path / 'workflow.db'}")
    monkeypatch.setattr(settings, "auth_enabled", False)
    monkeypatch.setattr(settings, "video_model", "efficientnetb4")
    monkeypatch.setattr(settings, "audio_model", "aasist")
    monkeypatch.setattr(settings, "audio_tab_voice_detectors", "aasist,vocoder_artifacts")
    monkeypatch.setattr(settings, "video_tab_voice_detectors", "vocoder_artifacts")
    for name in ("efficientnet_command", "scene_command", "aasist_command", "gan_artifact_command",
                 "vocoder_artifact_command", "micro_expression_command", "review_signals_command"):
        monkeypatch.setattr(settings, name, None)
    from deeptrace.db.session import reset_engine
    reset_engine()


@pytest.fixture
def calls(monkeypatch):
    """Record which adapters run. Each returns a functional score; unconfigured ones are not started."""
    invoked = []

    def fake(key, analyzer_class):
        def analyze(self, path, metadata):
            invoked.append(key)
            component = "audio" if key in {"aasist", "vocoder"} else "video"
            return ComponentResult(component=component, status="functional", model_name=self.model_name,
                model_version="test", detector_id=self.detector_id, task=self.task, synthetic_confidence=0.1)
        monkeypatch.setattr(analyzer_class, "analyze", analyze)

    for key, analyzer_class in ANALYZERS.items():
        fake(key, analyzer_class)
    return invoked


@pytest.fixture
def video_upload(monkeypatch, tmp_path):
    frames = tmp_path / "prepared" / "frames"
    frames.mkdir(parents=True)
    audio = tmp_path / "prepared" / "audio.wav"
    audio.write_bytes(wav_bytes())
    requested = {}

    def prepare(*_args, **kwargs):
        requested.update(kwargs)
        return frames, audio

    monkeypatch.setattr(api, "extract_metadata", lambda *a, **kw: MediaMetadata(filename="clip.mp4",
        media_kind="video", content_type="video/mp4", size_bytes=5, sha256="a" * 64, duration_seconds=2,
        codecs=["video:h264", "audio:aac"]))
    monkeypatch.setattr(api, "prepare_video", prepare)
    monkeypatch.setattr(api, "cleanup_prepared", lambda _path: None)
    return requested


def wav_bytes() -> bytes:
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(8000)
        wav.writeframes(b"\x00\x00" * 800)
    return output.getvalue()


def post_video(data=None):
    return client.post("/v1/analyze", files={"file": ("clip.mp4", b"video", "video/mp4")}, data=data or {})


def post_audio(data=None):
    return client.post("/v1/analyze", files={"file": ("voice.wav", wav_bytes(), "audio/wav")}, data=data or {})


# Backward compatibility ------------------------------------------------------------------------

def test_omitted_fields_keep_the_previous_audio_report(calls):
    report = post_audio().json()
    assert [c["task"] for c in report["components"]] == ["face_manipulation", "synthetic_video", "audio_spoof"]
    assert [c["status"] for c in report["components"]] == ["not_applicable", "not_applicable", "functional"]
    assert calls == ["aasist"]  # vocoder is unconfigured, so it is skipped as before
    assert report["screening"] == {"media_tab": None, "tasks_requested": ["audio_spoof"],
        "tasks_not_screened": [], "detectors_by_task": {"audio_spoof": ["aasist"]}}
    assert not any(line.startswith("Not screened") for line in report["limitations"])


def test_omitted_fields_keep_the_previous_video_detector_set(calls, video_upload, monkeypatch):
    monkeypatch.setattr(settings, "vocoder_artifact_command", "vocoder {audio_path}")
    report = post_video().json()
    assert calls == ["face", "scene", "aasist", "vocoder"]
    assert video_upload["frames"] is True
    assert report["screening"]["tasks_not_screened"] == []


# Only the selected detectors run -----------------------------------------------------------------

@pytest.mark.parametrize("task,expected", [
    ("face_manipulation", ["face"]),
    ("synthetic_video", ["scene", "gan"]),
    ("audio_spoof", ["vocoder"]),  # video tab default voice detectors
])
def test_each_video_question_runs_only_its_detectors(calls, video_upload, monkeypatch, task, expected):
    monkeypatch.setattr(settings, "gan_artifact_command", "gan {frames_dir}")
    monkeypatch.setattr(settings, "vocoder_artifact_command", "vocoder {audio_path}")
    response = post_video({"media_tab": "video", "tasks": [task]})
    assert response.status_code == 200, response.text
    assert calls == expected
    report = response.json()
    assert {c["task"] for c in report["components"]} == {task}
    assert report["screening"]["tasks_requested"] == [task]
    # Frames are only extracted when a frame-based question was selected.
    assert video_upload["frames"] is (task != "audio_spoof")


def test_unconfigured_gan_detector_is_still_skipped_when_scene_question_selected(calls, video_upload):
    report = post_video({"media_tab": "video", "tasks": ["synthetic_video"]}).json()
    assert calls == ["scene"]
    assert report["screening"]["detectors_by_task"] == {"synthetic_video": ["community_forensics"]}


def test_video_tab_defaults_to_all_three_questions(calls, video_upload):
    report = post_video({"media_tab": "video"}).json()
    assert report["screening"]["tasks_requested"] == ["face_manipulation", "synthetic_video", "audio_spoof"]
    # The video tab's voice detector is vocoder_artifacts; the configured audio model is not started.
    assert "aasist" not in calls


# Validation ---------------------------------------------------------------------------------------

@pytest.mark.parametrize("data,fragment", [
    ({"tasks": ["deepfake"]}, "Unknown screening question"),
    ({"tasks": [""]}, "at least one"),
    ({"media_tab": "document"}, "Unknown media_tab"),
    ({"media_tab": "image"}, "uploaded file is audio"),
    ({"media_tab": "audio", "tasks": ["face_manipulation"]}, "does not apply to audio"),
    ({"tasks": ["synthetic_video"]}, "does not apply to audio"),
    ({"media_tab": "video"}, "uploaded file is audio"),
    ({"media_tab": "video", "tasks": ["audio_spoof"]}, "uploaded file is audio"),
])
def test_invalid_selections_are_rejected(calls, data, fragment):
    response = post_audio(data)
    assert response.status_code == 422
    assert fragment in response.json()["detail"]
    assert calls == []


def test_audio_tab_rejects_video_files(calls, video_upload):
    response = post_video({"media_tab": "audio", "tasks": ["audio_spoof"]})
    assert response.status_code == 422
    assert "Video tab" in response.json()["detail"]
    assert calls == []


# Per-tab voice detectors ----------------------------------------------------------------------------

def test_audio_tab_runs_both_voice_detectors_and_reports_unconfigured_one(monkeypatch):
    def aasist(self, path, metadata):
        return ComponentResult(component="audio", status="functional", model_name=self.model_name,
            model_version="test", detector_id=self.detector_id, task=self.task, synthetic_confidence=0.2)
    monkeypatch.setattr(AASISTAudioAnalyzer, "analyze", aasist)
    report = post_audio({"media_tab": "audio", "tasks": ["audio_spoof"]}).json()
    assert [c["detector_id"] for c in report["components"]] == ["aasist", "lfcc_lcnn_artifacts"]
    vocoder = report["components"][1]
    assert vocoder["status"] == "unavailable"
    assert any("DEEPTRACE_VOCODER_ARTIFACT_COMMAND" in note for note in vocoder["notes"])
    assert report["screening"]["detectors_by_task"] == {"audio_spoof": ["aasist", "lfcc_lcnn_artifacts"]}
    assert any("answered by aasist, lfcc_lcnn_artifacts" in line for line in report["methods"])


def test_audio_tab_voice_detector_setting_is_honoured(calls, monkeypatch):
    monkeypatch.setattr(settings, "audio_tab_voice_detectors", "vocoder_artifacts")
    monkeypatch.setattr(settings, "vocoder_artifact_command", "vocoder {audio_path}")
    assert post_audio({"media_tab": "audio"}).status_code == 200
    assert calls == ["vocoder"]


def test_video_tab_voice_detector_setting_is_honoured(calls, video_upload, monkeypatch):
    monkeypatch.setattr(settings, "vocoder_artifact_command", "vocoder {audio_path}")
    monkeypatch.setattr(settings, "video_tab_voice_detectors", "aasist,vocoder_artifacts")
    post_video({"media_tab": "video", "tasks": ["audio_spoof"]})
    assert calls == ["aasist", "vocoder"]


@pytest.mark.parametrize("value", ["", "aasist,nes2net", " , "])
def test_voice_detector_settings_are_validated_at_startup(value):
    with pytest.raises(ValueError, match="TAB_VOICE_DETECTORS"):
        Settings(_env_file=None, audio_tab_voice_detectors=value)


def test_voice_detector_settings_accept_known_values():
    configured = Settings(_env_file=None, audio_tab_voice_detectors="vocoder_artifacts, aasist")
    assert configured.voice_detectors("audio") == ("vocoder_artifacts", "aasist")
    assert configured.voice_detectors("video") == ("vocoder_artifacts",)


# Report contract -------------------------------------------------------------------------------------

def test_unselected_questions_are_stated_as_not_screened(calls, video_upload):
    report = post_video({"media_tab": "video", "tasks": ["face_manipulation"]}).json()
    assert report["screening"] == {"media_tab": "video", "tasks_requested": ["face_manipulation"],
        "tasks_not_screened": ["synthetic_video", "audio_spoof"],
        "detectors_by_task": {"face_manipulation": ["deepfakebench_efficientnet_b4"]}}
    assert "Not screened: Synthetic scene (not selected)." in report["limitations"]
    assert "Not screened: synthetic or cloned voice (not selected)." in report["limitations"]
    assert "Not screened (not selected)" in report["summary"]
    assert report["overall_synthetic_confidence"] is None
    text = json.dumps(report).lower()
    for word in ("authentic\"", "all clear"):
        assert word not in text
    detail = client.get(f"/v1/analyses/{report['analysis_id']}").json()
    assert detail["screening"]["tasks_not_screened"] == ["synthetic_video", "audio_spoof"]
    draft = client.get(f"/v1/analyses/{report['analysis_id']}/report").json()
    assert "Not screened: synthetic or cloned voice" in draft["ai_original"]["limitations"]["text"]
    saved = client.get(f"/v1/reports/{report['report_id']}").json()
    assert saved["screening"] == report["screening"]


def test_review_checks_follow_the_selected_questions(calls, video_upload):
    report = post_video({"media_tab": "video", "tasks": ["audio_spoof"]}).json()
    assert {c["technique"] for c in report["review_checks"]} == {"mel_spectrogram", "vocoder", "background_noise"}
    report = post_video({"media_tab": "video", "tasks": ["synthetic_video"]}).json()
    assert {c["technique"] for c in report["review_checks"]} == {"gan_frequency", "compression"}
    report = post_video({"media_tab": "video", "tasks": ["face_manipulation"]}).json()
    assert {c["technique"] for c in report["review_checks"]} == {"blink", "facial_motion", "compression"}
    report = post_video().json()
    assert {c["technique"] for c in report["review_checks"]} == set(review_signals.TECHNIQUES)


def test_micro_expression_runs_only_with_the_face_question(calls, video_upload, monkeypatch):
    ran = []
    monkeypatch.setattr(settings, "micro_expression_command", "softnet {media_path}")
    monkeypatch.setattr(api, "analyze_micro_expression", lambda *a: ran.append(1) or review_signals.ReviewCheck(
        technique="micro_expression", title="Micro-expression intervals", modality="video", status="measured",
        method="SOFTNet", summary="ok"))
    post_video({"media_tab": "video", "tasks": ["synthetic_video"]})
    assert ran == []
    post_video({"media_tab": "video", "tasks": ["face_manipulation"]})
    assert ran == [1]


# Stored reports from before this change still load ---------------------------------------------------

def test_reports_stored_without_new_fields_still_load(calls):
    report = post_audio().json()
    with sqlite3.connect(settings.report_db_path) as connection:
        payload = json.loads(connection.execute("SELECT payload FROM reports").fetchone()[0])
        payload.pop("screening")
        payload.pop("forensics", None)
        connection.execute("UPDATE reports SET payload=?", (json.dumps(payload),))
    restored = client.get(f"/v1/reports/{report['report_id']}")
    assert restored.status_code == 200
    assert restored.json()["screening"] is None
    assert AdvisoryReport.model_validate(payload).forensics is None


def test_analyses_recorded_without_new_fields_still_load(calls):
    report = post_audio().json()
    from deeptrace.db.models import ModelRun
    from deeptrace.db.session import session_scope
    with session_scope() as session:
        for run in session.query(ModelRun).all():
            run.run_metadata = {key: value for key, value in (run.run_metadata or {}).items()
                if key not in {"screening", "forensics"}}
    detail = client.get(f"/v1/analyses/{report['analysis_id']}")
    assert detail.status_code == 200
    assert detail.json()["screening"] is None
    assert detail.json()["forensics"] is None


def test_model_info_lists_voice_detectors_per_tab():
    info = client.get("/v1/settings/models").json()
    assert info["tab_voice_detectors"] == {"audio": ["aasist", "vocoder_artifacts"], "video": ["vocoder_artifacts"]}


# Individual model selection ------------------------------------------------------------------------

@pytest.mark.parametrize("detectors,expected,tasks", [
    (["face"], ["face"], ["face_manipulation"]),
    (["gan_artifacts"], ["gan"], ["synthetic_video"]),
    (["scene", "speech"], ["scene", "aasist"], ["synthetic_video", "audio_spoof"]),
    (["vocoder_artifacts"], ["vocoder"], ["audio_spoof"]),
])
def test_named_detectors_run_alone_and_set_their_questions(calls, video_upload, monkeypatch, detectors, expected, tasks):
    monkeypatch.setattr(settings, "gan_artifact_command", "gan {frames_dir}")
    monkeypatch.setattr(settings, "vocoder_artifact_command", "vocoder {audio_path}")
    response = post_video({"media_tab": "video", "detectors": detectors})
    assert response.status_code == 200, response.text
    assert calls == expected
    assert response.json()["screening"]["tasks_requested"] == tasks
    # Frames are extracted for any frame-based model, including the GAN check on its own.
    assert video_upload["frames"] is any(item in {"face", "scene", "gan_artifacts"} for item in detectors)


def test_micro_expression_runs_only_when_chosen(calls, video_upload, monkeypatch):
    started = []
    monkeypatch.setattr(settings, "micro_expression_command", "softnet {media_path}")
    monkeypatch.setattr(api, "analyze_micro_expression", lambda *a, **kw: started.append("softnet"))
    post_video({"media_tab": "video", "detectors": ["face"]})
    assert started == []


@pytest.mark.parametrize("data,message", [
    ({"detectors": ["nope"]}, "Unknown model"),
    ({"detectors": [" "]}, "Select at least one model"),
    ({"detectors": ["face"], "tasks": ["audio_spoof"]}, "do not match"),
])
def test_invalid_detector_selection_is_rejected(calls, data, message):
    response = post_video({"media_tab": "video", **data})
    assert response.status_code == 422
    assert message in response.json()["detail"]
    assert calls == []


# Image tab -------------------------------------------------------------------------------------

PNG = (b"\x89PNG\r\n\x1a\n" + b"\x00" * 32)


def post_image(data=None, name="still.png", content_type="image/png"):
    return client.post("/v1/analyze", files={"file": (name, PNG, content_type)}, data=data or {})


@pytest.fixture
def staged(monkeypatch):
    """Capture the frames directory each frame model receives, and what it held at that moment."""
    seen = []
    original = api.prepare_image

    def prepare(path):
        frames = original(path)
        seen.append(sorted(item.name for item in frames.iterdir()))
        seen.append((frames / "frame_000001.jpg").read_bytes())
        return frames
    monkeypatch.setattr(api, "prepare_image", prepare)
    return seen


def test_image_tab_runs_the_frame_models_on_the_unchanged_image(calls, staged, monkeypatch):
    monkeypatch.setattr(settings, "gan_artifact_command", "gan {frames_dir}")
    monkeypatch.setattr(settings, "micro_expression_command", "softnet {media_path}")
    monkeypatch.setattr(settings, "review_signals_command", "signals {media_path}")
    response = post_image({"media_tab": "image"})
    assert response.status_code == 200, response.text
    report = response.json()
    assert calls == ["face", "scene", "gan"]  # no voice model, no micro-expression spotting
    assert report["media"]["media_kind"] == "image" and report["media"]["duration_seconds"] is None
    assert report["screening"]["media_tab"] == "image"
    assert report["screening"]["tasks_requested"] == ["face_manipulation", "synthetic_video"]
    assert report["screening"]["tasks_not_screened"] == []
    assert {c["task"] for c in report["components"]} == {"face_manipulation", "synthetic_video"}
    assert report["review_checks"] == []
    # One frame, byte-for-byte the upload: never re-encoded.
    assert staged == [["frame_000001.jpg"], PNG]
    assert any("single frame" in line for line in report["methods"])


def test_image_without_a_tab_screens_the_image_questions(calls, staged):
    report = post_image(name="still.jpg", content_type="application/octet-stream").json()
    assert report["media"]["media_kind"] == "image" and report["media"]["content_type"] == "image/jpeg"
    assert calls == ["face", "scene"]
    assert report["screening"]["tasks_requested"] == ["face_manipulation", "synthetic_video"]
    assert all(c["component"] == "video" for c in report["components"])


def test_image_tab_runs_only_the_chosen_models(calls, staged):
    response = post_image({"media_tab": "image", "detectors": ["scene"]})
    assert response.status_code == 200, response.text
    assert calls == ["scene"]
    assert response.json()["screening"]["tasks_not_screened"] == ["face_manipulation"]


@pytest.mark.parametrize("data,fragment", [
    ({"media_tab": "image", "tasks": ["audio_spoof"]}, "does not apply to image"),
    ({"media_tab": "image", "detectors": ["micro_expression"]}, "micro_expression does not apply to image"),
    ({"media_tab": "image", "detectors": ["speech"]}, "does not apply to image"),
    ({"media_tab": "video"}, "uploaded file is image"),
])
def test_invalid_image_selections_are_rejected(calls, staged, data, fragment):
    response = post_image(data)
    assert response.status_code == 422
    assert fragment in response.json()["detail"]
    assert calls == []


def test_unsupported_image_type_is_refused(calls):
    response = client.post("/v1/analyze", files={"file": ("still.gif", b"GIF89a", "image/gif")}, data={"media_tab": "image"})
    assert response.status_code == 415


# Running more models from the workspace ------------------------------------------------------------

def _face_only_case(calls):
    response = post_video({"media_tab": "video", "detectors": ["face"]})
    assert response.status_code == 200, response.text
    calls.clear()
    return response.json()


def test_case_lists_the_models_it_did_not_run(calls, video_upload, monkeypatch):
    monkeypatch.setattr(settings, "vocoder_artifact_command", "vocoder {audio_path}")
    report = _face_only_case(calls)
    detail = client.get(f"/v1/analyses/{report['analysis_id']}").json()
    # GAN and micro-expression are unconfigured here, so they are not offered.
    assert detail["detectors_not_run"] == ["scene", "speech", "vocoder_artifacts"]


def test_running_more_models_adds_them_to_the_same_case(calls, video_upload):
    report = _face_only_case(calls)
    analysis_id = report["analysis_id"]
    response = client.post(f"/v1/analyses/{analysis_id}/runs", json={"detectors": ["scene"]})
    assert response.status_code == 200, response.text
    assert calls == ["scene"]
    detail = response.json()
    assert [run["detector_id"] for run in detail["model_runs"]] == ["deepfakebench_efficientnet_b4", "community_forensics"]
    assert detail["screening"]["tasks_requested"] == ["face_manipulation", "synthetic_video"]
    assert detail["screening"]["tasks_not_screened"] == ["audio_spoof"]
    assert detail["screening"]["detectors_by_task"]["synthetic_video"] == ["community_forensics"]
    assert detail["detectors_not_run"] == ["speech"]
    # The draft and the stored report history both include the new model.
    draft = client.get(f"/v1/analyses/{analysis_id}/report").json()
    assert "Community Forensics" in draft["ai_original"]["models_used"]["text"]
    assert "Community Forensics" in draft["current"]["models_used"]["text"]
    stored = client.get(f"/v1/reports/{report['report_id']}").json()
    assert [c["detector_id"] for c in stored["components"]] == ["deepfakebench_efficientnet_b4", "community_forensics"]
    assert not any("Synthetic scene" in line for line in stored["limitations"] if line.startswith("Not screened"))


def test_running_more_models_as_a_job_matches_the_synchronous_result(calls, video_upload):
    import time
    analysis_id = _face_only_case(calls)["analysis_id"]
    submitted = client.post(f"/v1/analyses/{analysis_id}/runs/jobs", json={"detectors": ["scene"]})
    assert submitted.status_code == 202, submitted.text
    deadline = time.monotonic() + 30
    while (job := client.get(f"/v1/jobs/{submitted.json()['job_id']}").json())["status"] not in {"done", "error"}:
        assert time.monotonic() < deadline
        time.sleep(0.05)
    assert job["status"] == "done", job
    assert calls == ["scene"]
    assert [run["detector_id"] for run in job["result"]["model_runs"]] == ["deepfakebench_efficientnet_b4", "community_forensics"]
    assert job["result"] == client.get(f"/v1/analyses/{analysis_id}").json()


def test_running_more_models_job_reports_workflow_errors(calls, video_upload):
    import time
    analysis_id = _face_only_case(calls)["analysis_id"]
    submitted = client.post(f"/v1/analyses/{analysis_id}/runs/jobs", json={"detectors": ["face"]})
    assert submitted.status_code == 202
    deadline = time.monotonic() + 30
    while (job := client.get(f"/v1/jobs/{submitted.json()['job_id']}").json())["status"] not in {"done", "error"}:
        assert time.monotonic() < deadline
        time.sleep(0.05)
    assert job["status"] == "error"
    assert job["status_code"] == client.post(f"/v1/analyses/{analysis_id}/runs", json={"detectors": ["face"]}).status_code


def test_running_more_models_keeps_the_investigators_edits(calls, video_upload):
    analysis_id = _face_only_case(calls)["analysis_id"]
    edited = {"models_used": {"text": "My own model notes."}, "investigator_assessment": {"text": "Looks fine."}}
    assert client.put(f"/v1/analyses/{analysis_id}/report", json={"sections": edited}).status_code == 200
    assert client.post(f"/v1/analyses/{analysis_id}/runs", json={"detectors": ["scene"]}).status_code == 200
    draft = client.get(f"/v1/analyses/{analysis_id}/report").json()
    assert draft["current"]["models_used"] == {"text": "My own model notes.", "origin": "human"}
    assert draft["current"]["investigator_assessment"]["text"] == "Looks fine."
    # Unedited AI sections follow the new draft and stay marked as AI text.
    assert draft["current"]["automated_screening_results"] == draft["ai_original"]["automated_screening_results"]
    assert draft["current"]["automated_screening_results"]["origin"] == "ai"
    # A later edit elsewhere does not turn the refreshed AI sections into human text.
    client.put(f"/v1/analyses/{analysis_id}/report", json={"sections": {"reviewer_notes": {"text": "n"}}})
    after = client.get(f"/v1/analyses/{analysis_id}/report").json()
    assert after["current"]["automated_screening_results"]["origin"] == "ai"
    assert [item["kind"] for item in after["revisions"]].count("ai_generated") == 2


@pytest.mark.parametrize("detectors,status,fragment", [
    (["face"], 422, "already ran"),
    (["nope"], 422, "already ran or cannot run"),
    (["micro_expression"], 422, "cannot run"),  # unconfigured
    ([], 422, ""),
])
def test_models_that_cannot_be_added_are_refused(calls, video_upload, detectors, status, fragment):
    analysis_id = _face_only_case(calls)["analysis_id"]
    response = client.post(f"/v1/analyses/{analysis_id}/runs", json={"detectors": detectors})
    assert response.status_code == status
    assert fragment in response.text
    assert calls == []


def test_models_cannot_be_added_once_the_report_is_created(calls, video_upload):
    analysis_id = _face_only_case(calls)["analysis_id"]
    assert client.post(f"/v1/analyses/{analysis_id}/report/create").status_code == 200
    response = client.post(f"/v1/analyses/{analysis_id}/runs", json={"detectors": ["scene"]})
    assert response.status_code == 409
    assert calls == []
