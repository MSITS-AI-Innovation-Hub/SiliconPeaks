import io
import wave
import shutil
import subprocess

import pytest
from fastapi.testclient import TestClient

from deeptrace.main import app
from deeptrace.config import settings
from deeptrace import api

client = TestClient(app)


@pytest.fixture(autouse=True)
def isolated_report_database(monkeypatch, tmp_path) -> None:
    monkeypatch.setattr(settings, "report_db_path", tmp_path / "deeptrace.db")
    monkeypatch.setattr(settings, "report_media_dir", tmp_path / "report-media")
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{tmp_path / 'workflow.db'}")
    from deeptrace.db.session import reset_engine
    reset_engine()


def synthetic_wav() -> bytes:
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(8000)
        wav.writeframes(b"\x00\x00" * 800)
    return output.getvalue()


def test_poc_face_threshold_round_trips_through_upload_report_and_workflow(monkeypatch,tmp_path):
    import json
    import sys
    from deeptrace.schemas import MediaMetadata
    from deeptrace.ml.decision_rules import EFFICIENTNET_POC_THRESHOLD
    from test_decision_rules import face_payload

    frames = tmp_path/"frames"
    frames.mkdir()
    bridge = tmp_path/"face_runner.py"
    bridge.write_text("import json; print("+repr(json.dumps(face_payload([.8,EFFICIENTNET_POC_THRESHOLD])))+")")
    monkeypatch.setattr(settings,"auth_enabled",False)
    monkeypatch.setattr(settings,"video_model","efficientnetb4")
    monkeypatch.setattr(settings,"efficientnet_decision_rule","ffpp_c23_kaggle_v1")
    monkeypatch.setattr(settings,"efficientnet_command",f'{sys.executable} "{bridge}" --frames {{frames_dir}}')
    monkeypatch.setattr(settings,"decision_threshold",.5)
    for name in ("scene_command","aasist_command","gan_artifact_command","vocoder_artifact_command","micro_expression_command","review_signals_command"):
        monkeypatch.setattr(settings,name,None)
    monkeypatch.setattr(api,"extract_metadata",lambda *_args,**_kwargs:MediaMetadata(filename="test.mp4",media_kind="video",content_type="video/mp4",size_bytes=5,sha256="a"*64))
    monkeypatch.setattr(api,"prepare_video",lambda *_args,**_kwargs:(frames,None))
    monkeypatch.setattr(api,"cleanup_prepared",lambda _path:None)
    response=client.post("/v1/analyze",files={"file":("test.mp4",b"video","video/mp4")})
    assert response.status_code == 200
    report=response.json()
    face=report["components"][0]
    assert face["threshold"] == EFFICIENTNET_POC_THRESHOLD
    assert face["timestamps_seconds"] == [1.]
    assert face["samples"][0]["predicted_class"] == "no_elevated_signal"
    detail=client.get(f"/v1/analyses/{report['analysis_id']}").json()
    assert len(detail["findings"]) == 1
    assert detail["findings"][0]["threshold"] == EFFICIENTNET_POC_THRESHOLD
    assert detail["findings"][0]["start_time"] == 1.
    assert detail["model_runs"][0]["threshold"] == EFFICIENTNET_POC_THRESHOLD
    assert detail["model_runs"][0]["threshold_source"] == face["threshold_source"]
    saved=client.get(f"/v1/reports/{report['report_id']}").json()
    assert saved["components"][0]["threshold_source"] == "ffpp_c23_kaggle_v1_development_only_any_frame"
    info=client.get("/v1/settings/models").json()
    assert info["face_decision_threshold"] == EFFICIENTNET_POC_THRESHOLD
    assert info["decision_threshold"] == .5


def test_health() -> None:
    assert client.get("/health").json() == {"status": "ok"}


def test_opt_in_artifacts_persist_with_the_existing_workflow(monkeypatch,tmp_path):
    import json
    import sys
    from deeptrace.schemas import MediaMetadata
    monkeypatch.setattr(settings,'auth_enabled',False)
    for name in ('efficientnet_command','scene_command','aasist_command','review_signals_command'):
        monkeypatch.setattr(settings,name,None)
    def command(name,payload):
        p=tmp_path/(name+'.py')
        p.write_text('import json; print(json.dumps('+repr(payload)+'))')
        return f'{sys.executable} "{p}"'
    monkeypatch.setattr(settings,'gan_artifact_command',command('gan',{'samples':[
        {'path':'frame_000003.jpg','fake_probability':.9}], 'model_version':'pinned','checkpoint':'gan#sha256=x'}))
    monkeypatch.setattr(settings,'vocoder_artifact_command',command('vocoder',{'fake_probability':.7,
        'samples':[{'start_time':0,'end_time':3,'fake_probability':.7}],
        'model_version':'pinned','checkpoint':'lfcc#sha256=y'}))
    monkeypatch.setattr(settings,'micro_expression_command',command('micro',{
        'technique':'micro_expression','modality':'video','title':'Micro-expression intervals',
        'status':'measured','method':'SOFTNet','summary':'Candidate interval',
        'intervals':[{'start_time':1,'end_time':1.4,'regression_score':.6}]}))
    monkeypatch.setattr(api,'extract_metadata',lambda *a,**kw: MediaMetadata(filename='test.mp4',media_kind='video',
        content_type='video/mp4',size_bytes=10,sha256='a'*64,duration_seconds=3))
    monkeypatch.setattr(api,'prepare_video',lambda *a,**kw:(tmp_path,tmp_path/'audio.wav'))
    monkeypatch.setattr(api,'cleanup_prepared',lambda *a:None)
    report=client.post('/v1/analyze',files={'file':('test.mp4',b'test','video/mp4')}).json()
    assert len(report['components']) == 5
    assert report['components'][3]['detector_id'] == 'cnn_gan_artifacts'
    assert report['components'][4]['detector_id'] == 'lfcc_lcnn_artifacts'
    assert report['overall_synthetic_confidence'] is None
    restored=client.get('/v1/reports/'+report['report_id']).json()
    assert restored['review_checks'][-1]['technique'] == 'micro_expression'
    detail=client.get('/v1/analyses/'+report['analysis_id']).json()
    assert len(detail['model_runs']) == 5
    assert any(check['technique'] == 'micro_expression' for check in detail['review_checks'])
    assert any(f['model_name'] == 'CNNDetection ResNet-50 (blur/JPEG)' and f['start_time'] == 2 for f in detail['findings'])


def test_video_preparation_failure_still_returns_incomplete_report(monkeypatch):
    def broken(*args, **kwargs):
        raise RuntimeError("decoder unavailable")
    monkeypatch.setattr(settings,"auth_enabled",False)
    monkeypatch.setattr(settings,"aasist_command",None)
    monkeypatch.setattr(settings,"review_signals_command",None)
    for name in ("gan_artifact_command","vocoder_artifact_command","micro_expression_command"):
        monkeypatch.setattr(settings,name,None)  # independent of a local .env
    monkeypatch.setattr(api,"prepare_video",broken)
    response=client.post('/v1/analyze',files={'file':('broken.mp4',b'corrupted','video/mp4')})
    assert response.status_code == 200
    report=response.json()
    assert [c['status'] for c in report['components']] == ['error','error','unavailable']
    assert report['processing']['status'] == 'incomplete'
    assert report['overall_synthetic_confidence'] is None
    assert client.get('/v1/reports/'+report['report_id']).status_code == 200


def test_storage_failure_keeps_downloadable_response(monkeypatch):
    def broken(*args, **kwargs):
        raise OSError('storage unavailable')
    monkeypatch.setattr(settings,"auth_enabled",False)
    monkeypatch.setattr(settings,"aasist_command",None)
    monkeypatch.setattr(settings,"review_signals_command",None)
    monkeypatch.setattr(api,"persist_media",broken)
    response=client.post('/v1/analyze',files={'file':('synthetic.wav',synthetic_wav(),'audio/wav')})
    assert response.status_code == 200
    report=response.json()
    assert report['analysis_id'] is None
    assert report['processing']['media_storage'] == 'unavailable'
    assert report['processing']['report_storage'] == 'unavailable'
    assert any('download' in line.lower() or 'save this report' in line.lower() for line in report['limitations'])


def test_browser_missing_mime_accepts_known_poc_extension_only(monkeypatch):
    monkeypatch.setattr(settings,'auth_enabled',False)
    monkeypatch.setattr(settings,'aasist_command',None)
    response=client.post('/v1/analyze',files={'file':('synthetic.WAV',synthetic_wav(),'application/octet-stream')})
    assert response.status_code == 200
    assert response.json()['media']['content_type'] == 'audio/wav'
    assert client.post('/v1/analyze',files={'file':('file.txt',b'x','application/octet-stream')}).status_code == 415


@pytest.mark.parametrize('extension,mime,video',[
    ('mp4','video/mp4',True),('mov','video/quicktime',True),('avi','video/x-msvideo',True),
    ('mp3','audio/mpeg',False),('wav','audio/wav',False),('m4a','audio/mp4',False),
])
def test_six_poc_formats_decode_and_return_reports(tmp_path,monkeypatch,extension,mime,video):
    if not shutil.which('ffmpeg') or not shutil.which('ffprobe'):
        pytest.skip('FFmpeg and ffprobe required for real-format functional test')
    target=tmp_path/f'public-synthetic.{extension}'
    command=['ffmpeg','-nostdin','-v','error']
    if video: command += ['-f','lavfi','-i','testsrc2=size=64x64:rate=10']
    command += ['-f','lavfi','-i','sine=frequency=440:sample_rate=16000','-t','0.3']
    if video: command += ['-c:v','mpeg4','-c:a','pcm_s16le' if extension == 'avi' else 'aac']
    command.append(str(target))
    subprocess.run(command,check=True,capture_output=True)
    for name in ['aasist_command','scene_command','efficientnet_command','review_signals_command']:
        monkeypatch.setattr(settings,name,None)
    monkeypatch.setattr(settings,'auth_enabled',False)
    response=client.post('/v1/analyze',files={'file':(target.name,target.read_bytes(),mime)})
    assert response.status_code == 200
    report=response.json()
    assert report['media']['duration_seconds'] > 0
    assert report['media']['sha256']
    assert report['processing']['report_storage'] == 'saved'
    assert report['analysis_id']
    assert report['components'][0]['status'] == ('unavailable' if video else 'not_applicable')


def test_browser_can_send_delete() -> None:
    response = client.options(
        "/v1/reports/example",
        headers={
            "Origin": "http://localhost:3000",
            "Access-Control-Request-Method": "DELETE",
            "Access-Control-Request-Headers": "authorization",
        },
    )
    assert response.status_code == 200
    assert "DELETE" in response.headers["access-control-allow-methods"]


def test_auth_config_enables_local_employee_login(monkeypatch) -> None:
    monkeypatch.setattr(settings, "auth_enabled", True)
    monkeypatch.setattr(settings, "auth_mode", "employee")
    response = client.get("/v1/auth/config")
    assert response.status_code == 200
    assert response.json()["enabled"] is True
    assert response.json()["mode"] == "employee"


def test_analysis_requires_token_when_auth_enabled(monkeypatch) -> None:
    monkeypatch.setattr(settings, "auth_enabled", True)
    response = client.post("/v1/analyze", files={"file": ("synthetic.wav", synthetic_wav(), "audio/wav")})
    assert response.status_code == 401
    assert response.headers["www-authenticate"] == "Bearer"


def test_employee_login_issues_token_and_protects_analysis(monkeypatch) -> None:
    monkeypatch.setattr(settings, "auth_enabled", True)
    monkeypatch.setattr(settings, "auth_mode", "employee")
    monkeypatch.setattr(settings, "employee_username", "dps.employee")
    monkeypatch.setattr(settings, "employee_password", "test-employee-password")
    monkeypatch.setattr(settings, "jwt_secret", "test-secret-that-is-long-enough-for-tests")
    denied = client.post("/v1/auth/login", json={"username": "dps.employee", "password": "wrong"})
    assert denied.status_code == 401
    login = client.post("/v1/auth/login", json={"username": "dps.employee", "password": "test-employee-password"})
    assert login.status_code == 200
    token = login.json()["access_token"]
    response = client.post("/v1/analyze", headers={"Authorization": f"Bearer {token}"},
        files={"file": ("notes.txt", b"hello", "text/plain")})
    assert response.status_code == 415


def test_backend_does_not_serve_frontend():
    assert client.get("/").status_code == 404
    assert client.get("/login").status_code == 404


def test_frontend_cors_preflight():
    response = client.options("/v1/analyze", headers={
        "Origin": "http://localhost:3000",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type",
    })
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "http://localhost:3000"
    denied = client.options("/v1/analyze", headers={
        "Origin": "https://untrusted.example",
        "Access-Control-Request-Method": "POST",
    })
    assert denied.status_code == 400
    assert "access-control-allow-origin" not in denied.headers


def test_audio_vertical_slice(monkeypatch) -> None:
    monkeypatch.setattr(settings, "auth_enabled", False)
    monkeypatch.setattr(settings, "aasist_command", None)
    response = client.post("/v1/analyze", files={"file": ("synthetic.wav", synthetic_wav(), "audio/wav")})
    assert response.status_code == 200
    report = response.json()
    assert report["advisory_only"] is True
    assert report["media"]["media_kind"] == "audio"
    assert report["media"]["duration_seconds"] == 0.1
    assert report["components"][0]["status"] == "not_applicable"
    assert report["components"][1]["status"] == "not_applicable"
    assert report["components"][2]["status"] == "unavailable"
    assert report["overall_synthetic_confidence"] is None
    assert "No applicable detector" in report["summary"]


def test_reports_are_persisted_and_reloaded(monkeypatch, tmp_path) -> None:
    monkeypatch.setattr(settings, "auth_enabled", False)
    monkeypatch.setattr(settings, "aasist_command", None)
    monkeypatch.setattr(settings, "report_db_path", tmp_path / "deeptrace.db")

    analyzed = client.post(
        "/v1/analyze",
        files={"file": ("persisted.wav", synthetic_wav(), "audio/wav")},
    )
    assert analyzed.status_code == 200
    report = analyzed.json()

    # A draft is saved but not published: the Reports list holds created reports only.
    history = client.get("/v1/reports")
    assert history.status_code == 200
    assert history.json() == []
    from deeptrace.report_store import publish_report
    assert publish_report(settings.report_db_path, report["report_id"], "dps.supervisor")
    assert client.get("/v1/reports").json() == [{
        "report_id": report["report_id"],
        "generated_at": report["generated_at"],
        "filename": "persisted.wav",
        "media_kind": "audio",
        "overall_synthetic_confidence": None,
        "owner": "local-development",
        "workflow_status": "reviewed",
        "reviewer": "dps.supervisor",
        "analysis_id": report["analysis_id"],
    }]

    restored = client.get(f"/v1/reports/{report['report_id']}")
    assert restored.status_code == 200
    assert restored.json() == {**report, "workflow_status": "reviewed", "reviewer": "dps.supervisor"}
    removed = client.delete(f"/v1/reports/{report['report_id']}")
    assert removed.status_code == 204
    assert client.get(f"/v1/reports/{report['report_id']}").status_code == 404
    assert client.get("/v1/reports").json() == []


def test_investigator_creates_report_without_review_and_admin_can_read_it(monkeypatch) -> None:
    monkeypatch.setattr(settings, "auth_enabled", True)
    monkeypatch.setattr(settings, "auth_mode", "employee")
    monkeypatch.setattr(settings, "employee_username", "dps.employee")
    monkeypatch.setattr(settings, "employee_password", "analyst-pass")
    monkeypatch.setattr(settings, "admin_username", "dps.admin")
    monkeypatch.setattr(settings, "admin_password", "admin-pass")
    monkeypatch.setattr(settings, "jwt_secret", "test-secret-that-is-long-enough-for-tests")
    monkeypatch.setattr(settings, "aasist_command", None)

    analyst_login = client.post(
        "/v1/auth/login", json={"username": "dps.employee", "password": "analyst-pass"},
    ).json()
    admin_login = client.post(
        "/v1/auth/login", json={"username": "dps.admin", "password": "admin-pass"},
    ).json()
    assert analyst_login["role"] == "analyst"
    assert admin_login["role"] == "administrator"
    analyst_headers = {"Authorization": f"Bearer {analyst_login['access_token']}"}
    admin_headers = {"Authorization": f"Bearer {admin_login['access_token']}"}

    analyzed = client.post(
        "/v1/analyze", headers=analyst_headers,
        files={"file": ("review.wav", synthetic_wav(), "audio/wav")},
    )
    report_id = analyzed.json()["report_id"]
    analysis_id = analyzed.json()["analysis_id"]
    assert client.get("/v1/reports", headers=analyst_headers).json() == []
    # The review/approval endpoints are gone.
    assert client.post(f"/v1/reports/{report_id}/submit", headers=analyst_headers).status_code in {404, 405}
    assert client.post(f"/v1/analyses/{analysis_id}/report/submit", headers=analyst_headers).status_code in {404, 405}

    analyst_comment = client.post(
        f"/v1/reports/{report_id}/comments", headers=analyst_headers,
        json={"body": "Check the audio model coverage."},
    )
    assert analyst_comment.status_code == 200
    comments = client.get(f"/v1/reports/{report_id}/comments", headers=admin_headers)
    assert comments.json()[0]["author"] == "dps.employee"
    analyst_note = client.put(
        f"/v1/reports/{report_id}/notebook", headers=analyst_headers,
        json={"body": "Private analyst notes"},
    )
    assert analyst_note.status_code == 200
    assert client.get(f"/v1/reports/{report_id}/notebook", headers=admin_headers).json()["body"] == ""

    created = client.post(f"/v1/analyses/{analysis_id}/report/create", headers=analyst_headers)
    assert created.status_code == 200
    assert client.get(f"/v1/reports/{report_id}", headers=analyst_headers).json()["workflow_status"] == "reviewed"
    for headers in (analyst_headers, admin_headers):
        published = client.get("/v1/reports", headers=headers).json()
        assert [(item["report_id"], item["analysis_id"]) for item in published] == [(report_id, analysis_id)]
        assert published[0]["owner"] == "dps.employee"
    media = client.get(f"/v1/reports/{report_id}/media", headers=admin_headers)
    assert media.status_code == 200
    assert media.content == synthetic_wav()

    profile = client.patch(
        "/v1/profile", headers=admin_headers,
        json={"display_name": "Taylor Reed", "title": "Systems Lead"},
    )
    assert profile.json() == {
        "username": "dps.admin", "role": "administrator",
        "display_name": "Taylor Reed", "title": "Systems Lead",
    }


def test_rejects_unsupported_type(monkeypatch) -> None:
    monkeypatch.setattr(settings, "auth_enabled", False)
    response = client.post("/v1/analyze", files={"file": ("notes.txt", b"hello", "text/plain")})
    assert response.status_code == 415


@pytest.mark.parametrize(("content_type", "expected"), [
    ("video/mp4", "video"),
    ("video/quicktime", "video"),
    ("video/x-msvideo", "video"),
    ("video/avi", "video"),
    ("audio/mpeg", "audio"),
    ("audio/wav", "audio"),
    ("audio/x-wav", "audio"),
    ("audio/mp4", "audio"),
    ("audio/x-m4a", "audio"),
])
def test_classifies_scope_media_types(content_type, expected):
    from deeptrace.media import classify_media

    assert classify_media(content_type) == expected


def test_candidate_selection_and_report_documentation(monkeypatch):
    from deeptrace.analyzers.audio import AASISTAudioAnalyzer
    from deeptrace.schemas import ComponentResult
    monkeypatch.setattr(settings, 'auth_enabled', False)
    monkeypatch.setattr(settings, 'audio_model', 'aasist-l')
    monkeypatch.setattr(settings, 'scene_command', None)
    def infer(self, path, metadata):
        assert self.model_name == 'AASIST-L'
        assert path.exists()
        return ComponentResult(component='audio', status='functional', model_name=self.model_name,
            model_version='test', checkpoint='fixture-hash', synthetic_confidence=0.7)
    monkeypatch.setattr(AASISTAudioAnalyzer, 'analyze', infer)
    response = client.post('/v1/analyze', files={'file': ('synthetic.wav', synthetic_wav(), 'audio/wav')})
    report = response.json()
    assert response.status_code == 200
    assert report['components'][2]['model_name'] == 'AASIST-L'
    assert report['components'][0]['model_name'] == 'DeepfakeBench EfficientNet-B4'
    assert report['overall_synthetic_confidence'] is None
    assert report['report_version'] == '0.3'
    assert len(report['integrity']['received_file_hash']) == 64
    assert report['references'] and report['methods'] and report['limitations']


def test_video_returns_three_independent_detectors_without_weighted_report(monkeypatch, tmp_path):
    from deeptrace import api
    from deeptrace.analyzers.audio import AASISTAudioAnalyzer
    from deeptrace.analyzers.video import EfficientNetVideoAnalyzer
    from deeptrace.schemas import ComponentResult

    frames = tmp_path / "prepared" / "frames"
    frames.mkdir(parents=True)
    (frames / "frame_000001.jpg").write_bytes(b"frame")
    audio = tmp_path / "prepared" / "audio.wav"
    audio.write_bytes(synthetic_wav())

    def prepare(*_args, **_kwargs):
        return frames, audio

    def video_infer(self, path, metadata):
        assert path == frames and metadata.media_kind == "video"
        return ComponentResult(component="video", status="functional", model_name=self.model_name,
            model_version="test-video", synthetic_confidence=0.8)

    def audio_infer(self, path, metadata):
        assert path == audio and metadata.media_kind == "video"
        return ComponentResult(component="audio", status="functional", model_name=self.model_name,
            model_version="test-audio", synthetic_confidence=0.2)

    monkeypatch.setattr(settings, "auth_enabled", False)
    monkeypatch.setattr(api, "prepare_video", prepare)
    monkeypatch.setattr(api, "cleanup_prepared", lambda _path: None)
    monkeypatch.setattr(EfficientNetVideoAnalyzer, "analyze", video_infer)
    monkeypatch.setattr(AASISTAudioAnalyzer, "analyze", audio_infer)
    monkeypatch.setattr(settings, "video_model", "efficientnetb4")
    monkeypatch.setattr(settings, "audio_model", "aasist")
    monkeypatch.setattr(settings, "visual_weight", 0.75)
    monkeypatch.setattr(settings, "scene_command", None)
    for name in ("gan_artifact_command", "vocoder_artifact_command", "micro_expression_command", "review_signals_command"):
        monkeypatch.setattr(settings, name, None)  # independent of a local .env

    response = client.post("/v1/analyze", files={"file": ("clip.mp4", b"video", "video/mp4")})
    assert response.status_code == 200
    report = response.json()
    assert [component["status"] for component in report["components"]] == ["functional", "unavailable", "functional"]
    assert report["overall_synthetic_confidence"] is None
    assert [item["model_score"] for item in report["evidence_summary"]] == [0.8, None, 0.2]
    assert "independent" in report["summary"]

    from deeptrace.analyzers.video import SceneVideoAnalyzer

    def scene_infer(self, path, metadata):
        assert path == frames
        return ComponentResult(component="video", status="functional", model_name=self.model_name,
            model_version="test-scene", synthetic_confidence=0.96)

    monkeypatch.setattr(SceneVideoAnalyzer, "analyze", scene_infer)
    monkeypatch.setattr(settings, "scene_command", "scene {frames_dir}")
    report = client.post("/v1/analyze", files={"file": ("clip.mp4", b"video", "video/mp4")}).json()
    assert report["components"][0]["synthetic_confidence"] == 0.8
    assert report["components"][1]["synthetic_confidence"] == 0.96
    assert report["components"][1]["model_name"].endswith("Community Forensics ViT-S/384 (frontier fine-tune)")
    assert report["overall_synthetic_confidence"] is None


def _wait_for_job(job_id: str, headers: dict | None = None) -> dict:
    import time
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        response = client.get(f"/v1/jobs/{job_id}", headers=headers or {})
        assert response.status_code == 200, response.text
        job = response.json()
        if job["status"] in {"done", "error"}:
            return job
        time.sleep(0.05)
    raise AssertionError("job did not finish")


def test_analyze_job_returns_at_once_and_polls_to_the_report(monkeypatch):
    monkeypatch.setattr(settings, "auth_enabled", False)
    monkeypatch.setattr(settings, "aasist_command", None)
    submitted = client.post("/v1/analyze/jobs", files={"file": ("synthetic.wav", synthetic_wav(), "audio/wav")})
    assert submitted.status_code == 202
    assert submitted.json()["status"] in {"queued", "running", "done"}
    job = _wait_for_job(submitted.json()["job_id"])
    assert job["status"] == "done"
    assert job["status_code"] == 200
    synchronous = client.post("/v1/analyze", files={"file": ("synthetic.wav", synthetic_wav(), "audio/wav")}).json()
    assert job["result"]["media"] == synchronous["media"]
    assert job["result"]["analysis_id"]


def test_analyze_job_reports_the_same_error_as_the_synchronous_endpoint(monkeypatch):
    monkeypatch.setattr(settings, "auth_enabled", False)
    submitted = client.post("/v1/analyze/jobs", files={"file": ("file.txt", b"x", "application/octet-stream")})
    assert submitted.status_code == 202
    job = _wait_for_job(submitted.json()["job_id"])
    assert job == {**job, "status": "error", "status_code": 415, "result": None}
    assert job["detail"]


def test_analyze_job_rejects_bad_requests_before_queueing(monkeypatch):
    monkeypatch.setattr(settings, "auth_enabled", False)
    response = client.post("/v1/analyze/jobs", files={"file": ("synthetic.wav", synthetic_wav(), "audio/wav")},
        data={"media_tab": "not-a-tab"})
    assert response.status_code == 422


def test_jobs_are_visible_only_to_their_owner(monkeypatch):
    from deeptrace import jobs
    monkeypatch.setattr(settings, "auth_enabled", False)
    job = jobs.submit("someone-else", "analyze", lambda: {"ok": True}, failure_detail="failed")
    assert client.get(f"/v1/jobs/{job.id}").status_code == 404
    assert client.get("/v1/jobs/does-not-exist").status_code == 404


def test_unexpected_job_failure_is_reported_without_internals():
    from deeptrace import jobs
    def broken():
        raise RuntimeError("secret internal detail")
    job = jobs.submit("owner", "analyze", broken, failure_detail="The file could not be analyzed.")
    import time
    deadline = time.monotonic() + 5
    while job.status not in {"done", "error"} and time.monotonic() < deadline:
        time.sleep(0.01)
    assert job.public()["status"] == "error"
    assert job.public()["status_code"] == 500
    assert job.public()["detail"] == "The file could not be analyzed."
