import logging
import os
import tempfile
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from time import perf_counter
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit
from sqlalchemy.exc import SQLAlchemyError

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse

from deeptrace.analyzers import (
    AASISTAudioAnalyzer, CombinedVideoAnalyzer, EfficientNetVideoAnalyzer, EffortVideoAnalyzer, Nes2NetAudioAnalyzer,
    SceneVideoAnalyzer,
)
from deeptrace.analyzers.review_signals import analyze_micro_expression, analyze_review_signals
from deeptrace.analyzers.artifacts import GANArtifactAnalyzer, VocoderArtifactAnalyzer
from deeptrace.auth import employee_login, local_auto_login_available, require_user
from deeptrace.config import settings
from deeptrace.ml.calibration import CalibrationRegistry
from deeptrace import forensics, jobs
from deeptrace.media import cleanup_prepared, extract_metadata, prepare_image, prepare_video
from deeptrace.profiling import AnalysisProfile
from deeptrace.schemas import (
    AdvisoryReport, CommentCreate, CommentResponse, ComponentResult, LoginRequest, LoginResponse,
    NotebookResponse, NotebookUpdate, ProfileResponse, ProfileUpdate, ScreeningScope,
)
from deeptrace.reporting import LIMITATIONS, build_report
from deeptrace.screening import (
    TASKS, VOICE_IDS, ScreeningPlan, ScreeningRequest, ScreeningRequestError, merge_scope, parse_request,
    plan as screening_plan,
)
from deeptrace.db.session import session_scope
from deeptrace.report_store import (
    add_comment, can_access_report, delete_report, get_media_path, get_notebook, get_profile, get_report,
    list_comments, list_reports, report_owner, save_notebook, save_report, update_profile,
)
from deeptrace.storage import delete_media, persist_media, resolve_media
from deeptrace.workflow import service as workflow_service
from deeptrace.workflow.access import WorkflowError
from deeptrace.workflow.schemas import AnalysisDetail, RunModelsIn

logger = logging.getLogger("deeptrace.api")

router = APIRouter()


# Loaded once per process. Only artifacts matching a detector's model version and checkpoint apply.
CALIBRATIONS = CalibrationRegistry.load(settings.calibration_dir)
logger.info("score calibrations loaded: %s", CALIBRATIONS.versions() or "none")


@router.get("/v1/auth/config")
def auth_config() -> dict[str, str | bool | None]:
    return {"enabled": settings.auth_enabled, "mode": settings.auth_mode, "domain": settings.cognito_domain,
        "client_id": settings.cognito_app_client_id, "redirect_uri": settings.cognito_redirect_uri,
        "logout_uri": settings.cognito_logout_uri,
        "local_auto_login": local_auto_login_available()}


@router.post("/v1/auth/login", response_model=LoginResponse)
def login(credentials: LoginRequest) -> LoginResponse:
    if not settings.auth_enabled or settings.auth_mode != "employee":
        raise HTTPException(status_code=404, detail="Employee login is not enabled")
    token, role = employee_login(credentials.username, credentials.password)
    return LoginResponse(access_token=token, expires_in=settings.token_minutes * 60, role=role)


@router.post('/v1/auth/local-login', response_model=LoginResponse)
def local_login(request: Request) -> LoginResponse:
    if not local_auto_login_available():
        raise HTTPException(status_code=404, detail='Local automatic login is not enabled')
    origin = request.headers.get('origin')
    loopback = {'localhost', '127.0.0.1', '::1'}
    if request.url.hostname not in loopback or (origin and (origin not in settings.frontend_origins or urlsplit(origin).hostname not in loopback)):
        raise HTTPException(status_code=403, detail='Local automatic login requires a local application origin')
    token, role = employee_login(settings.employee_username or '', settings.employee_password or '')
    response = LoginResponse(access_token=token, expires_in=settings.token_minutes * 60, role=role)
    return response


@router.post("/v1/analyze", response_model=AdvisoryReport)
async def analyze(file: UploadFile = File(...), media_tab: str | None = Form(None),
                  tasks: list[str] | None = Form(None), detectors: list[str] | None = Form(None),
                  user: dict = Depends(require_user)) -> AdvisoryReport:
    """Screen one upload. ``media_tab`` and repeated ``tasks`` fields select what to screen for;
    repeated ``detectors`` fields instead choose individual models (their questions follow).

    Omitting both keeps the behaviour that predates targeted screening (docs/api.md).
    """
    request = await _parse_upload_request(file, media_tab, tasks, detectors)
    profile = AnalysisProfile()
    profile.log_start()
    path = await _save_upload(file, profile)
    try:
        return await run_in_threadpool(_screen_upload, path, Path(file.filename or "upload").name,
            file.content_type or "application/octet-stream", user, profile, request)
    finally:
        _discard_upload(path, profile)


@router.post("/v1/analyze/jobs", status_code=202)
async def analyze_job(file: UploadFile = File(...), media_tab: str | None = Form(None),
                      tasks: list[str] | None = Form(None), detectors: list[str] | None = Form(None),
                      user: dict = Depends(require_user)) -> dict:
    """Same screening as ``POST /v1/analyze``, but answers at once with a job id to poll at
    ``GET /v1/jobs/{job_id}``. Use it behind proxies that cut off long requests (CloudFront)."""
    request = await _parse_upload_request(file, media_tab, tasks, detectors)
    profile = AnalysisProfile()
    profile.log_start()
    path = await _save_upload(file, profile)
    filename = Path(file.filename or "upload").name
    content_type = file.content_type or "application/octet-stream"
    job = jobs.submit(str(user["sub"]), "analyze",
        lambda: _screen_upload(path, filename, content_type, user, profile, request).model_dump(mode="json"),
        failure_detail="The file could not be analyzed.", cleanup=lambda: _discard_upload(path, profile),
        on_unclaimed=_notify_left_behind)
    return job.public()


def _notify_left_behind(job: jobs.Job) -> None:
    """Email the owner when an analysis finishes after they left the page. A link only, never case details."""
    from deeptrace import notifications
    analysis_id = job.result.get("analysis_id") if job.status == "done" and isinstance(job.result, dict) else None
    email = notifications.analysis_ready(analysis_id) if job.status == "done" else notifications.analysis_failed()
    notifications.send_now(email, [job.owner])


@router.get("/v1/jobs/{job_id}")
def job_status(job_id: str, user: dict = Depends(require_user)) -> dict:
    job = jobs.get(job_id, str(user["sub"]))
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found. It may have expired or the server restarted; try again.")
    return job.public()


async def _parse_upload_request(file: UploadFile, media_tab: str | None, tasks: list[str] | None,
                                detectors: list[str] | None) -> ScreeningRequest:
    try:
        return parse_request(media_tab, tasks, detectors)
    except ScreeningRequestError as exc:
        await file.close()
        raise HTTPException(status_code=422, detail=str(exc)) from exc


async def _save_upload(file: UploadFile, profile: AnalysisProfile) -> Path:
    """Stream the upload to the upload directory, enforcing the size limit. Closes ``file``."""
    suffix = Path(file.filename or "upload").suffix
    settings.upload_dir.mkdir(parents=True, exist_ok=True)
    fd, raw_path = tempfile.mkstemp(prefix="deeptrace-", suffix=suffix, dir=settings.upload_dir)
    path = Path(raw_path)
    size = 0
    try:
        with os.fdopen(fd, "wb") as target:
            while chunk := await file.read(1024 * 1024):
                size += len(chunk)
                if size > settings.max_upload_mb * 1024 * 1024:
                    raise HTTPException(status_code=413, detail="Upload exceeds configured size limit")
                target.write(chunk)
    except BaseException:
        _discard_upload(path, profile)
        raise
    finally:
        await file.close()
    profile.add("upload/save", perf_counter() - profile.started)
    return path


def _discard_upload(path: Path, profile: AnalysisProfile) -> None:
    if not settings.keep_uploads:
        path.unlink(missing_ok=True)
    profile.log()


def _fixed(result):
    """A job whose result is already known (not applicable, or preparation failed)."""
    return lambda: result


def _run_jobs(jobs: list[Callable[[], Any]], max_parallel: int,
              background: list[Callable[[], Any]] | None = None) -> list[tuple[Any, float]]:
    """Run independent jobs, up to max_parallel at once; returns (result, seconds) in job order.

    Jobs are adapter calls that wait on runner subprocesses or warm workers, so threads overlap them
    without the API process doing model work. max_parallel=1 runs them in order, as before.

    ``background`` jobs load no models (forensic command-line tools), so they do not count against
    max_parallel: each runs on its own thread alongside the detector jobs. Their results follow the
    detector results in the returned list.
    """
    def timed(job):
        started = perf_counter()
        result = job()
        return result, perf_counter() - started

    background = background or []
    side = ThreadPoolExecutor(max_workers=len(background), thread_name_prefix="deeptrace-forensics") if background else None
    try:
        side_futures = [side.submit(timed, job) for job in background] if side else []
        if max_parallel <= 1 or len(jobs) <= 1:
            results = [timed(job) for job in jobs]
        else:
            with ThreadPoolExecutor(max_workers=min(max_parallel, len(jobs)), thread_name_prefix="deeptrace-detector") as pool:
                futures = [pool.submit(timed, job) for job in jobs]
                results = [future.result() for future in futures]
        return [*results, *(future.result() for future in side_futures)]
    finally:
        if side:
            side.shutdown(wait=True)


def _forensic_evidence(path: Path, metadata, audio_wav: Path | None):
    """Forensic panel for one upload. A forensic failure never fails the analysis."""
    try:
        return forensics.run_forensics(path, metadata, audio_wav=audio_wav, ffmpeg=settings.ffmpeg_path,
            ffprobe=settings.ffprobe_path, exiftool=settings.exiftool_path, timeout=settings.forensics_timeout_seconds)
    except Exception as exc:  # noqa: BLE001
        logger.warning("forensic_evidence_failed %s", type(exc).__name__)
        return [], {}


def _voice_detectors(scope: ScreeningPlan, vocoder_configured: bool) -> tuple[str, ...]:
    """Voice detectors answering audio_spoof. Legacy requests keep the historical set."""
    if scope.legacy:
        return ("aasist", "vocoder_artifacts") if vocoder_configured else ("aasist",)
    if scope.detectors is not None:
        return tuple(VOICE_IDS[item] for item in scope.detectors if item in VOICE_IDS)
    return settings.voice_detectors(scope.voice_tab or "audio")


def _screen_upload(path: Path, filename: str, content_type: str, user: dict,
                   profile: AnalysisProfile | None = None,
                   request: ScreeningRequest | None = None) -> AdvisoryReport:
    profile = profile or AnalysisProfile()
    report = _screen_media(path, filename, content_type, profile, request or ScreeningRequest(media_tab=None, tasks=None))
    return _persist_screening(report, path, user, profile)


def _processing_method(media_kind: str, frames: bool) -> str:
    if media_kind == "video":
        return (f"Video preparation requested: JPEG sampling every {settings.frame_interval_seconds}s, maximum {settings.max_frames} frames; mono 16 kHz audio extraction. Actual coverage and failures are recorded in component notes."
            if frames else "Video preparation requested: mono 16 kHz audio extraction only (no frame-based question was selected).")
    if media_kind == "image":
        return "Image passed unchanged to the selected frame models as a single frame (no re-encoding); there is no timeline or audio."
    return "Audio passed to selected inference adapter; resampling and analyzed duration are recorded in component notes."


def _screen_media(path: Path, filename: str, content_type: str, profile: AnalysisProfile,
                  request: ScreeningRequest, run_forensics: bool = True) -> AdvisoryReport:
    """Run the requested detectors on one file and build its report. Nothing is persisted here."""
    prepared_frames = None
    try:
        try:
            media_timings = {}
            metadata = extract_metadata(path, filename, content_type, settings.ffprobe_path,
                profile.metadata, media_timings)
            for name, elapsed in media_timings.items():
                profile.add(name, elapsed)
        except ValueError as exc:
            raise HTTPException(status_code=415, detail=str(exc)) from exc
        try:
            scope = screening_plan(request, metadata.media_kind)
        except ScreeningRequestError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        face_analyzer = (EfficientNetVideoAnalyzer(settings.efficientnet_command, settings.frame_interval_seconds,
            explain=settings.explain, decision_rule=settings.efficientnet_decision_rule,
            face_detect_workers=settings.face_detect_workers)
            if settings.video_model == "efficientnetb4" else EffortVideoAnalyzer(settings.effort_command, settings.frame_interval_seconds))
        scene_analyzer = SceneVideoAnalyzer(settings.scene_command, settings.frame_interval_seconds)
        audio = (Nes2NetAudioAnalyzer(settings.nes2net_command) if settings.audio_model == "nes2net"
            else AASISTAudioAnalyzer(settings.aasist_command, settings.audio_model, settings.aasist_window_mode))
        gan_analyzer = GANArtifactAnalyzer(settings.gan_artifact_command, settings.frame_interval_seconds)
        vocoder_analyzer = VocoderArtifactAnalyzer(settings.vocoder_artifact_command)
        if settings.threshold_policy == "calibrated_fpr_cap_0_05":
            for analyzer in (face_analyzer, scene_analyzer, audio, gan_analyzer, vocoder_analyzer):
                analyzer.threshold_rules = CALIBRATIONS
        # Legacy requests keep every question for the media kind (audio files get not_applicable video
        # components, as before). Targeted requests start only the detectors of the selected questions.
        included = set(TASKS) if scope.legacy else set(scope.tasks)
        voice = _voice_detectors(scope, bool(vocoder_analyzer.command)) if "audio_spoof" in included else ()
        run_face = scope.runs("face", "face_manipulation" in included)
        run_scene = scope.runs("scene", "synthetic_video" in included)
        # Opt-in, as before: skipped when unconfigured.
        run_gan = scope.runs("gan_artifacts", "synthetic_video" in included) and bool(gan_analyzer.command)
        run_micro = scope.runs("micro_expression", run_face)
        run_audio_model = "aasist" in voice
        # In targeted mode a selected-but-unconfigured vocoder detector still reports `unavailable`.
        run_vocoder = "vocoder_artifacts" in voice
        video = metadata.media_kind == "video"
        image = metadata.media_kind == "image"
        extracted_audio = None
        preparation_error = None
        if image:
            # One still: staged as a single frame for the frame models. No audio, no motion.
            started = perf_counter()
            try:
                prepared_frames = prepare_image(path)
            except RuntimeError as exc:
                preparation_error = type(exc).__name__
                metadata.extraction_warnings.append("Image preparation could not complete; image checks are unavailable.")
            profile.add("image staging", perf_counter() - started)
            image_failed = ["Image preparation failed; the image was not assessed."]
            face_job = ((lambda: face_analyzer.analyze(prepared_frames, metadata)) if not preparation_error else
                _fixed(ComponentResult(component="video", status="error", model_name=face_analyzer.model_name,
                    model_version="not_run", task="face_manipulation", notes=image_failed)))
            scene_job = ((lambda: scene_analyzer.analyze(prepared_frames, metadata)) if not preparation_error else
                _fixed(ComponentResult(component="video", status="error", model_name=scene_analyzer.model_name,
                    model_version="not_run", task="synthetic_video", notes=image_failed)))
            audio_applicable = False
            audio_job = _fixed(ComponentResult(component="audio", status="not_applicable", model_name=audio.model_name,
                model_version="n/a", task="audio_spoof", notes=["A still image has no audio."]))
        elif video:
            media_timings = {}
            try:
                prepared_frames, extracted_audio = prepare_video(path, settings.ffmpeg_path,
                    settings.frame_interval_seconds, settings.max_frames, media_timings, profile.metadata,
                    frames=run_face or run_scene or run_gan)
            except RuntimeError as exc:
                preparation_error = type(exc).__name__
                metadata.extraction_warnings.append("Video preparation could not complete; video checks are unavailable.")
            for name, elapsed in media_timings.items():
                profile.add(name, elapsed)
            frames_failed = ["Video preparation failed; no frames were assessed."]
            face_job = ((lambda: face_analyzer.analyze(prepared_frames, metadata)) if not preparation_error else
                _fixed(ComponentResult(component="video", status="error", model_name=face_analyzer.model_name,
                    model_version="not_run", task="face_manipulation", notes=frames_failed)))
            scene_job = ((lambda: scene_analyzer.analyze(prepared_frames, metadata)) if not preparation_error else
                _fixed(ComponentResult(component="video", status="error", model_name=scene_analyzer.model_name,
                    model_version="not_run", task="synthetic_video", notes=frames_failed)))
            audio_applicable = True
            if preparation_error or extracted_audio:
                audio_source = path if preparation_error else extracted_audio
                audio_job = lambda: audio.analyze(audio_source, metadata)
            else:
                audio_expected = any(codec.startswith("audio:") for codec in metadata.codecs) or bool(metadata.extraction_warnings)
                # Audio analyzers never return not_applicable themselves, so this is the only such case.
                audio_applicable = audio_expected
                audio_job = _fixed(ComponentResult(component="audio", status="error" if audio_expected else "not_applicable",
                    model_name=audio.model_name, model_version="not_run", task="audio_spoof",
                    notes=["Audio extraction failed; no audio was assessed." if audio_expected else "No audio stream was reported by the media probe."]))
        else:
            face_job = _fixed(ComponentResult(component="video", status="not_applicable", model_name=face_analyzer.model_name,
                model_version="n/a", detector_id="deepfakebench_efficientnet_b4", task="face_manipulation"))
            scene_job = _fixed(ComponentResult(component="video", status="not_applicable", model_name=scene_analyzer.model_name,
                model_version="n/a", detector_id="community_forensics", task="synthetic_video"))
            audio_job = lambda: audio.analyze(path, metadata)
            audio_applicable = True
        # Each detector job produces one independent component, in report order; nothing is combined
        # across detectors. Entries are (profile label or None to skip profiling, analyzer, job).
        detector_jobs = []
        if run_face:
            detector_jobs.append((f"{face_analyzer.model_name} detector" if video or image else None, face_analyzer, face_job))
        if run_scene:
            detector_jobs.append(("CommFor detector" if video or image else None, scene_analyzer, scene_job))
        if run_audio_model:
            detector_jobs.append((f"{audio.model_name} detector", audio, audio_job))
        for analyzer, wanted, applicable, source in (
            (gan_analyzer, run_gan, video or image, prepared_frames),
            (vocoder_analyzer, run_vocoder, audio_applicable, (extracted_audio or path) if video else path),
        ):
            if not wanted:
                continue
            if not applicable or source is None:
                job = _fixed(ComponentResult(component='video' if isinstance(analyzer, GANArtifactAnalyzer) else 'audio',
                    status='not_applicable' if not applicable else 'error', model_name=analyzer.model_name,
                    model_version='not_run', detector_id=analyzer.detector_id, task=analyzer.task,
                    notes=['No applicable media stream.' if not applicable else 'Frame preparation failed.']))
            else:
                job = (lambda analyzer=analyzer, source=source: analyzer.analyze(source, metadata))
            detector_jobs.append((analyzer.model_name, analyzer, job))
        # The review-signal techniques (blink, motion, compression over time, voice) need a timeline,
        # and micro-expression spotting needs motion: none runs on a still image.
        review_jobs = [] if image else [("supplementary review measurements", lambda: analyze_review_signals(
            settings.review_signals_command, path, metadata, settings.review_signals_timeout_seconds))]
        if settings.micro_expression_command and run_micro and not image:
            review_jobs.append(("micro-expression spotting",
                lambda: [analyze_micro_expression(settings.micro_expression_command, path, metadata)]))
        # Forensic evidence runs on every upload, whatever questions were selected.
        forensic_audio = extracted_audio if video else None
        # Adding models to an existing case keeps that case's forensic panel, so it is not recomputed.
        forensic_job = lambda: _forensic_evidence(path, metadata, forensic_audio)
        started = perf_counter()
        outcomes = _run_jobs([job for *_, job in [*detector_jobs, *review_jobs]], settings.max_parallel_runners,
            background=[forensic_job] if run_forensics else [])
        profile.add(f"detectors + review measurements + forensics, wall time (up to {settings.max_parallel_runners} concurrent detectors)",
            perf_counter() - started)
        forensic_checks = None
        if run_forensics:
            (forensic_checks, forensic_timings), forensic_elapsed = outcomes.pop()
            profile.add("forensic evidence (concurrent)", forensic_elapsed)
            for name, elapsed in forensic_timings.items():
                profile.add(f"forensics: {name}", elapsed, depth=1)
        detector_outcomes, review_outcomes = outcomes[:len(detector_jobs)], outcomes[len(detector_jobs):]
        for (label, analyzer, _), (_, elapsed) in zip(detector_jobs, detector_outcomes):
            if label is not None:
                profile.add_runner(label, elapsed, analyzer.last_profile)
        for (label, _), (_, elapsed) in zip(review_jobs, review_outcomes):
            profile.add(label, elapsed)
        components = [CALIBRATIONS.apply(result, settings.calibration_prior, media_kind=metadata.media_kind) for result, _ in detector_outcomes]
        review_checks = [check for checks, _ in review_outcomes for check in checks
            if scope.keeps_review_check(check.technique)]
        detectors_by_task: dict[str, list[str]] = {}
        for component in components:
            if component.task in scope.tasks:
                detectors_by_task.setdefault(component.task, []).append(component.detector_id or component.model_name)
        screening = ScreeningScope(media_tab=scope.media_tab, tasks_requested=list(scope.tasks),
            tasks_not_screened=list(scope.not_screened), detectors_by_task=detectors_by_task)
        started = perf_counter()
        report = build_report(metadata, components, keep_uploads=settings.keep_uploads,
            review_checks=review_checks, screening=screening, forensics=forensic_checks,
            visual_weight=settings.visual_weight,
            processing_methods=[_processing_method(metadata.media_kind, run_face or run_scene or run_gan)])
        profile.add("aggregation/report build", perf_counter() - started)
        report.processing = _processing_status(report, profile)
        return report
    finally:
        if prepared_frames:
            cleanup_prepared(prepared_frames)


def _processing_status(report: AdvisoryReport, profile: AnalysisProfile) -> dict:
    return {"status": "incomplete" if any(c.status in {"error", "unavailable"} for c in report.components) else "completed",
        "supplementary_status": "partial" if any(c.status in {"error", "unavailable"} for c in report.review_checks) else "completed",
        "elapsed_seconds": round(perf_counter() - profile.started, 3), "media_storage": "pending", "workflow_storage": "pending", "report_storage": "pending"}


def _persist_screening(report: AdvisoryReport, path: Path, user: dict, profile: AnalysisProfile) -> AdvisoryReport:
    started = perf_counter()
    report.owner = str(user["sub"])
    from deeptrace.db.session import session_scope
    from deeptrace.workflow.service import owner_storage_id, record_screening
    try:
        with session_scope() as session:
            owner_id = owner_storage_id(session, str(user["sub"]), str(user["role"]))
    except (OSError, SQLAlchemyError):
        owner_id = None  # media is still kept, under the ungrouped <report_id>/ layout
    try:
        stored_media = persist_media(report.report_id, path, report.media.filename, owner_id)
        report.processing["media_storage"] = "saved"
    except OSError:
        stored_media = None
        report.processing["media_storage"] = "unavailable"
        report.limitations.append("The received media could not be retained; playback is unavailable. Save this report before leaving the page.")
    profile.add("persistence: media copy", perf_counter() - started)
    started = perf_counter()
    if stored_media is not None:
        try:
            with session_scope() as session:
                report.analysis_id = record_screening(
                    session, owner=str(user["sub"]), role=str(user["role"]),
                    report=report, media_path=stored_media,
                )
            report.processing["workflow_storage"] = "saved"
        except (OSError, SQLAlchemyError):
            report.analysis_id = None
            report.processing["workflow_storage"] = "unavailable"
            report.limitations.append("The review workspace could not be saved. Download this report and retry when storage is available.")
    else:
        report.processing["workflow_storage"] = "unavailable"
    profile.add("persistence: workflow DB", perf_counter() - started)
    started = perf_counter()
    try:
        report.processing["elapsed_seconds"] = round(perf_counter() - profile.started, 3)
        report.processing["report_storage"] = "saved"
        if stored_media is None:
            raise OSError("No retained media")
        save_report(settings.report_db_path, str(user["sub"]), report, stored_media)
    except (OSError, sqlite3.Error):
        report.processing["report_storage"] = "unavailable"
        report.limitations.append("Report history could not be saved. This report is available in the current response; download it before leaving.")
    profile.add("persistence: legacy DB", perf_counter() - started)
    return report


@router.post("/v1/analyses/{analysis_id}/runs", response_model=AnalysisDetail)
def run_more_models(analysis_id: str, body: RunModelsIn, user: dict = Depends(require_user)) -> dict:
    """Run detectors that screening did not run on the case's retained media, and add their results.

    Only the case's investigator may do this, while the report is open for editing. Detectors that
    already ran cannot be re-run (``detectors_not_run`` on the analysis lists what can).
    """
    return _run_more_models(analysis_id, body, user)


@router.post("/v1/analyses/{analysis_id}/runs/jobs", status_code=202)
def run_more_models_job(analysis_id: str, body: RunModelsIn, user: dict = Depends(require_user)) -> dict:
    """``POST /v1/analyses/{id}/runs`` as a background job; poll ``GET /v1/jobs/{job_id}``."""
    job = jobs.submit(str(user["sub"]), "runs",
        lambda: AnalysisDetail.model_validate(_run_more_models(analysis_id, body, user), from_attributes=True).model_dump(mode="json"),
        failure_detail="The models could not be run.")
    return job.public()


def _run_more_models(analysis_id: str, body: RunModelsIn, user: dict) -> dict:
    try:
        with session_scope() as session:
            target = workflow_service.additional_run_target(session, user, analysis_id, body.detectors)
    except WorkflowError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    previous = get_report(settings.report_db_path, str(user["sub"]), str(user["role"]), target["legacy_report_id"])
    if previous is None:
        raise HTTPException(status_code=409, detail="The stored screening report for this case could not be read.")
    path = resolve_media(target["storage_key"])
    if path is None:
        raise HTTPException(status_code=404, detail="Media not found")
    try:
        request = parse_request(target["media_kind"], None, target["detectors"])
    except ScreeningRequestError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    profile = AnalysisProfile()
    profile.log_start()
    try:
        added = _screen_media(path, target["filename"], target["content_type"], profile, request, run_forensics=False)
    finally:
        profile.log()
    merged, new_checks = _merge_reports(previous, added)
    try:
        with session_scope() as session:
            detail = workflow_service.append_model_runs(session, user, analysis_id, report=merged,
                components=added.components, review_checks=new_checks, detectors=target["detectors"])
            # Inside the session: if the report history cannot be updated, the case is not changed either.
            save_report(settings.report_db_path, target["owner"], merged, target["storage_key"])
    except WorkflowError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except (OSError, sqlite3.Error, SQLAlchemyError) as exc:
        raise HTTPException(status_code=503, detail="The new results could not be saved; try again.") from exc
    return detail


def _merge_reports(previous: AdvisoryReport, added: AdvisoryReport) -> tuple[AdvisoryReport, list]:
    """The case's report with ``added``'s detectors included. Returns it and the newly kept review checks."""
    kind = previous.media.media_kind
    techniques = {item.technique for item in previous.review_checks}
    new_checks = [item for item in added.review_checks if item.technique not in techniques]
    components = [*previous.components, *added.components]
    scope = ScreeningScope(**merge_scope(previous.screening.model_dump() if previous.screening else None,
        added.screening.model_dump() if added.screening else {}, kind))
    frames = any(item.component == "video" and item.status != "not_applicable" for item in components)
    merged = build_report(previous.media, components, keep_uploads=settings.keep_uploads,
        review_checks=[*previous.review_checks, *new_checks], screening=scope, forensics=previous.forensics,
        visual_weight=settings.visual_weight, processing_methods=[_processing_method(kind, frames)])
    # Storage notices from the original screening still apply.
    merged.limitations.extend(item for item in previous.limitations
        if item not in merged.limitations and item not in LIMITATIONS and not item.startswith("Not screened:"))
    merged.report_id, merged.generated_at = previous.report_id, previous.generated_at
    merged.owner, merged.reviewer, merged.workflow_status = previous.owner, previous.reviewer, previous.workflow_status
    merged.analysis_id = previous.analysis_id
    merged.processing = {**previous.processing, "status": "incomplete" if any(
        item.status in {"error", "unavailable"} for item in components) else "completed"}
    return merged, new_checks


@router.get("/v1/reports")
def report_history(user: dict = Depends(require_user)) -> list[dict]:
    """Created reports, each with its case id so the investigator can reopen the case to recreate it."""
    rows = list_reports(settings.report_db_path, str(user["sub"]), str(user["role"]))
    with session_scope() as session:
        cases = workflow_service.analysis_ids_for_reports(session, [row["report_id"] for row in rows])
    return [{**row, "analysis_id": cases.get(row["report_id"])} for row in rows]


@router.delete("/v1/reports/{report_id}", status_code=204)
def remove_report(report_id: str, user: dict = Depends(require_user)) -> None:
    owner = report_owner(settings.report_db_path, report_id)
    if owner is None:
        raise HTTPException(status_code=404, detail="Report not found")
    if user["role"] != "administrator" and owner != user["sub"]:
        raise HTTPException(status_code=403, detail="Only the report owner can delete it")
    try:
        with session_scope() as session:
            media_keys = workflow_service.delete_analysis_for_report(session, user, report_id)
    except WorkflowError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    stored = delete_report(settings.report_db_path, report_id)
    for key in {stored, *media_keys} - {None, ""}:
        try:
            delete_media(key)
        except OSError:  # records are gone; an orphaned object is left for the bucket lifecycle rule
            logger.warning("media_delete_failed report=%s", report_id)


@router.delete("/v1/analyses/{analysis_id}", status_code=204)
def remove_analysis(analysis_id: str, user: dict = Depends(require_user)) -> None:
    """Delete a case from the workspace, with its media and any draft report record."""
    try:
        with session_scope() as session:
            media_keys, legacy_report_id = workflow_service.delete_analysis(session, user, analysis_id)
    except WorkflowError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    stored = delete_report(settings.report_db_path, legacy_report_id) if legacy_report_id else None
    for key in {stored, *media_keys} - {None, ""}:
        try:
            delete_media(key)
        except OSError:  # records are gone; an orphaned object is left for the bucket lifecycle rule
            logger.warning("media_delete_failed analysis=%s", analysis_id)


@router.get("/v1/reports/{report_id}", response_model=AdvisoryReport)
def saved_report(report_id: str, user: dict = Depends(require_user)) -> AdvisoryReport:
    report = get_report(settings.report_db_path, str(user["sub"]), str(user["role"]), report_id)
    if report is None:
        raise HTTPException(status_code=404, detail="Report not found")
    return report


def ensure_report_access(report_id: str, user: dict) -> None:
    if not can_access_report(
        settings.report_db_path, str(user["sub"]), str(user["role"]), report_id,
    ):
        raise HTTPException(status_code=404, detail="Report not found")


@router.get("/v1/reports/{report_id}/comments", response_model=list[CommentResponse])
def report_comments(report_id: str, user: dict = Depends(require_user)) -> list[CommentResponse]:
    ensure_report_access(report_id, user)
    return list_comments(settings.report_db_path, report_id)


@router.post("/v1/reports/{report_id}/comments", response_model=CommentResponse)
def create_report_comment(
    report_id: str, comment: CommentCreate, user: dict = Depends(require_user),
) -> CommentResponse:
    ensure_report_access(report_id, user)
    body = comment.body.strip()
    if not body:
        raise HTTPException(status_code=422, detail="Comment cannot be empty")
    return add_comment(
        settings.report_db_path, report_id, str(user["sub"]), str(user["role"]),
        body,
    )


@router.get("/v1/reports/{report_id}/notebook", response_model=NotebookResponse)
def report_notebook(report_id: str, user: dict = Depends(require_user)) -> NotebookResponse:
    ensure_report_access(report_id, user)
    return get_notebook(settings.report_db_path, report_id, str(user["sub"]))


@router.put("/v1/reports/{report_id}/notebook", response_model=NotebookResponse)
def update_report_notebook(
    report_id: str, notebook: NotebookUpdate, user: dict = Depends(require_user),
) -> NotebookResponse:
    ensure_report_access(report_id, user)
    return save_notebook(
        settings.report_db_path, report_id, str(user["sub"]), notebook.body,
    )


@router.get("/v1/reports/{report_id}/media")
def report_media(report_id: str, user: dict = Depends(require_user)) -> FileResponse:
    media_path = resolve_media(get_media_path(
        settings.report_db_path, str(user["sub"]), str(user["role"]), report_id,
    ))
    if media_path is None:
        raise HTTPException(status_code=404, detail="Media not found")
    return FileResponse(media_path, filename=media_path.name)


@router.get("/v1/profile", response_model=ProfileResponse)
def profile(user: dict = Depends(require_user)) -> ProfileResponse:
    return get_profile(settings.report_db_path, str(user["sub"]), str(user["role"]))


@router.patch("/v1/profile", response_model=ProfileResponse)
def edit_profile(update: ProfileUpdate, user: dict = Depends(require_user)) -> ProfileResponse:
    return update_profile(
        settings.report_db_path, str(user["sub"]), str(user["role"]),
        update.display_name, update.title,
    )
