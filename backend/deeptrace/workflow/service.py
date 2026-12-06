"""Case workflow. AI text is preserved; investigator text is a new revision."""

import sqlite3
import json
import logging
from datetime import datetime, timezone
from uuid import uuid4

from sqlalchemy import func, select
from sqlalchemy.orm.attributes import flag_modified
from sqlalchemy.orm import Session, selectinload

from deeptrace import notifications
from deeptrace.config import settings
from deeptrace.db.models import (
    Analysis, AttributionArtifact, AuditEvent, Comment, Finding, FindingReview, MediaFile,
    MediaObservation, ModelRun, Report, ReportRevision, User,
)
from deeptrace.db.session import ROLES
from deeptrace.ml.assistant_context import detector_summary, media_facts
from deeptrace.ml.assistant import RulesCaseAssistant
from deeptrace.ml.attribution import AASISTAudioAttribution
from deeptrace.ml.detectors import detection_from_component
from deeptrace.ml.decision_rules import EFFICIENTNET_RULES
from deeptrace.schemas import AdvisoryReport
from deeptrace.screening import TASK_QUESTIONS, TASK_SUBJECTS
from deeptrace.workflow import usage
from deeptrace.workflow.access import (
    DISPOSITIONS, EDITABLE_STATUSES, REPORTED, SCREENING, WorkflowError, can_read, can_review_finding,
    canonical_role, display_user, hash_password, mentions_in,
)

logger = logging.getLogger("deeptrace.workflow")
assistant = RulesCaseAssistant()

LIMITATION = (
    "DeepTrace provides automated screening assistance. Model outputs and "
    "attribution visualizations are advisory and require qualified human interpretation."
)

# Report outline, in reading order. Numbering and grouping (4 = data and results) live in the frontend
# (lib/report-outline.ts); keys are stored data and never change. Layout follows SWGDE 18-Q-002-1.0 section 5.
SECTIONS = [
    ("analysis_information", "Requested examination"),
    ("media_information", "Evidence submitted"),
    ("models_used", "Examination and processing methodology"),
    ("automated_screening_results", "Detector results"),
    ("video_findings", "Video findings"),
    ("audio_findings", "Audio findings"),
    ("investigator_assessment", "Opinions and conclusions"),
    ("items_requiring_additional_review", "Items requiring additional review"),
    ("limitations", "Limitations"),
    ("reviewer_notes", "Additional notes"),
]
# Administrative facts the investigator records for the report (SWGDE 18-Q-002 §5.1-5.2). DeepTrace cannot
# know them, so they start empty and print "Not recorded" until written. Reports created before these keys
# existed simply lack them; read them through _section().
ADMIN_SECTIONS = [
    ("examining_organization", "Examining organization"),
    ("agency_case_number", "Submitting agency case number"),
    ("requesting_organization", "Requesting organization"),
    ("request_date", "Request date"),
    ("request_authority", "Authority for request"),
]
SECTIONS = SECTIONS + ADMIN_SECTIONS
SECTION_KEYS = [key for key, _label in SECTIONS]
SECTION_LABELS = dict(SECTIONS)
HUMAN_SECTIONS = {"investigator_assessment", "items_requiring_additional_review", "reviewer_notes",
                  *(key for key, _label in ADMIN_SECTIONS)}


def _section(body: dict, key: str) -> dict:
    """A report-body section; keys added after a report was drafted read as empty investigator text."""
    return body.get(key) or {"text": "", "origin": "human"}


def owner_storage_id(session: Session, owner: str, role: str) -> str:
    """Stable ``users.id`` for the uploader, creating the account row if needed. Used to group media."""
    return _ensure_user(session, owner, role).id


def record_screening(session: Session, *, owner: str, role: str, report: AdvisoryReport, media_path: str) -> str:
    user = _ensure_user(session, owner, role)
    now = datetime.now(timezone.utc)
    analysis = Analysis(
        id=str(uuid4()), owner_id=user.id, legacy_report_id=report.report_id,
        title=report.media.filename, status=SCREENING, created_at=now, updated_at=now,
    )
    session.add(analysis)
    session.add(MediaFile(
        id=str(uuid4()), analysis_id=analysis.id, filename=report.media.filename,
        media_kind=report.media.media_kind, content_type=report.media.content_type,
        size_bytes=report.media.size_bytes, sha256=report.media.sha256,
        duration_seconds=report.media.duration_seconds, container=report.media.container,
        storage_key=media_path,
    ))
    _audit(session, owner, "MEDIA_UPLOADED", "analysis", analysis.id, {})
    _audit(session, owner, "ANALYSIS_STARTED", "analysis", analysis.id, {})
    created = _record_components(session, analysis, report, report.components, now, case_records=True)
    body = _draft_report(report, created)
    report_row = Report(
        id=str(uuid4()), analysis_id=analysis.id, status="draft",
        ai_original=body, current_body=body, created_at=now, updated_at=now,
    )
    session.add(report_row)
    session.flush()
    session.add(ReportRevision(
        id=str(uuid4()), report_id=report_row.id, author="deeptrace", kind="ai_generated", body=body, created_at=now,
    ))
    _audit(session, owner, "ANALYSIS_COMPLETED", "analysis", analysis.id, {"finding_count": len(created)})
    _audit(session, owner, "REPORT_GENERATED", "report", report_row.id, {"analysis_id": analysis.id})
    logger.info("analysis_completed %s", json.dumps({"analysis_id": analysis.id, "actor_id": owner}))
    return analysis.id


def _record_components(session: Session, analysis: Analysis, report: AdvisoryReport, components: list,
                       now: datetime, *, case_records: bool, runs: list | None = None) -> list[Finding]:
    """Store one ModelRun per component, with its findings and attributions.

    ``case_records`` stores the case-level records (review checks, screening scope, forensics) on the
    runs, as for a new case. ``runs`` collects the created ModelRun rows when given.
    """
    created: list[Finding] = []
    runs = runs if runs is not None else []
    recorded_modalities = set()
    media_kind = report.media.media_kind
    for index, component in enumerate(components):
        preprocessing = _preprocessing(component.component, media_kind)
        if component.detector_id == 'cnn_gan_artifacts':
            preprocessing += '-rgb-imagenet-uncropped-v1'
        elif component.detector_id == 'lfcc_lcnn_artifacts':
            preprocessing += '-lfcc20-deltas-fft1024-v1'
        if component.coverage and component.coverage.get("mode") == "full":
            preprocessing += "-full-window-v1"
        detection = detection_from_component(
            component, report.media,
            # Rules other than the plain 0.5 default (EfficientNet PoC, calibrated thresholds) travel on the component.
            threshold=None if component.threshold_source not in (None, "default_model_decision_rule") else settings.decision_threshold,
            preprocessing_version=preprocessing,
        )
        if case_records and component.component not in recorded_modalities:
            detection.metadata["review_checks"] = [item.model_dump(mode="json") for item in report.review_checks if item.modality == component.component]
            recorded_modalities.add(component.component)
        if case_records and index == 0:
            # Case-level records ride on the first run's JSON metadata, like review_checks: no new columns.
            for key in ("screening", "forensics"):
                value = getattr(report, key)
                if value is not None:
                    detection.metadata[key] = (value.model_dump(mode="json") if hasattr(value, "model_dump")
                        else [item.model_dump(mode="json") for item in value])
        applied = component.calibration if (component.calibration or {}).get("status") == "applied" else None
        if component.threshold_source:
            # Where the decision threshold came from (calibrated_fpr_cap_0_05:<version> or the default rule).
            detection.metadata["threshold_source"] = component.threshold_source
        if component.calibration:
            # Stored with the run's JSON metadata (no new columns): interval, prior, dataset, limitations.
            detection.metadata["calibration"] = component.calibration
        model_run = ModelRun(
            id=str(uuid4()), analysis_id=analysis.id, modality=component.component,
            model_name=detection.model_name, model_version=detection.model_version,
            checkpoint=detection.checkpoint, preprocessing_version=detection.preprocessing_version,
            status=detection.status, threshold=detection.threshold, raw_score=detection.score,
            calibrated_probability=component.calibrated_probability if applied else None,
            calibration_version=applied["version"] if applied else None,
            sample_scores=detection.sample_scores, notes=detection.notes,
            run_metadata=detection.metadata, created_at=now,
        )
        session.add(model_run)
        session.flush()
        for draft in detection.findings:
            finding = Finding(
                id=str(uuid4()), analysis_id=analysis.id, model_run_id=model_run.id,
                modality=draft.modality, start_time=draft.start_time, end_time=draft.end_time,
                model_name=detection.model_name, model_version=detection.model_version,
                preprocessing_version=detection.preprocessing_version, raw_logits=draft.raw_logits,
                raw_score=draft.raw_score, normalized_score=draft.normalized_score,
                calibrated_probability=None, threshold=draft.threshold,
                predicted_class=draft.predicted_class, attribution_method=draft.attribution_method,
                score_scope=draft.score_scope, human_disposition=None,
            )
            session.add(finding)
            session.flush()
            explanation = _explain(draft.modality, draft.attribution)
            session.add(AttributionArtifact(
                id=str(uuid4()), finding_id=finding.id, method=explanation["method"],
                available=bool(explanation.get("available")), summary=explanation["summary"],
                artifact_metadata={key: value for key, value in explanation.items() if key != "summary"},
                created_at=now,
            ))
            created.append(finding)
    return created


def dashboard(session: Session, user: dict) -> dict:
    owner = None if canonical_role(str(user["role"])) == "administrator" else user["sub"]
    return {
        "screening": _summaries(session, user, statuses=[SCREENING], owner=owner)[:8],
        "recently_reported": _summaries(session, user, statuses=[REPORTED], owner=owner)[:8],
    }


def queue(session: Session, user: dict) -> list[dict]:
    """Open cases: those still in screening. Cases with a created report are listed under Reports."""
    owner = None if canonical_role(str(user["role"])) == "administrator" else user["sub"]
    return _summaries(session, user, statuses=[SCREENING], owner=owner)


def search(session: Session, user: dict, query: str) -> list[dict]:
    needle = f"%{query.strip().lower()}%"
    if needle == "%%":
        raise WorkflowError(422, "Enter a search term")
    visible = _visible_ids(session, user)
    if not visible:
        return []
    filename_ids = set(session.scalars(
        select(MediaFile.analysis_id).where(
            MediaFile.analysis_id.in_(visible), func.lower(MediaFile.filename).like(needle),
        )
    ))
    comment_ids = set(session.scalars(
        select(Comment.analysis_id).where(
            Comment.analysis_id.in_(visible), func.lower(Comment.body).like(needle),
        )
    ))
    title_ids = set(session.scalars(
        select(Analysis.id).where(Analysis.id.in_(visible), func.lower(Analysis.title).like(needle))
    ))
    matched = filename_ids | comment_ids | title_ids
    if not matched:
        return []
    return [_summary(item) for item in _load_many(session, matched)]


def get_analysis(session: Session, user: dict, analysis_id: str) -> dict:
    analysis = _require(session, user, analysis_id)
    return _detail(analysis)


def media_path(session: Session, user: dict, analysis_id: str) -> str:
    analysis = _require(session, user, analysis_id)
    if not analysis.media_files:
        raise WorkflowError(404, "Media not found")
    return analysis.media_files[0].storage_key


FORENSIC_ARTIFACTS = {
    "keyframes.zip": ("application/zip", "keyframes"),
    "spectrogram.png": ("image/png", "spectrogram"),
    "spectrogram-track.png": ("image/png", "spectrogram-track"),
}


def forensic_artifact(session: Session, user: dict, analysis_id: str, name: str) -> tuple[bytes, str, str]:
    """Generate keyframes or a spectrogram from retained media, on demand, in a temporary directory.

    Authorization is exactly that of the media itself (``media_path``). Nothing is cached or sent anywhere.
    Returns (content, media type, download filename).
    """
    from deeptrace import forensics
    from deeptrace.storage import resolve_media
    if name not in FORENSIC_ARTIFACTS:
        raise WorkflowError(404, "Unknown forensic artifact")
    key = media_path(session, user, analysis_id)
    analysis = _require(session, user, analysis_id)
    media_kind = analysis.media_files[0].media_kind
    if name == "keyframes.zip" and media_kind != "video":
        raise WorkflowError(404, "Keyframes are only available for video recordings")
    path = resolve_media(key)
    if path is None:
        raise WorkflowError(404, "Media not found")
    timeout = max(settings.forensics_timeout_seconds, 60)
    try:
        content = (forensics.keyframes_zip(path, settings.ffmpeg_path, timeout) if name == "keyframes.zip"
            else forensics.spectrogram_png(path, settings.ffmpeg_path, settings.ffprobe_path, timeout,
                                           track=name == "spectrogram-track.png"))
    except forensics.NoAudioStream as exc:
        raise WorkflowError(404, "This recording has no audio stream, so no spectrogram is available") from exc
    except Exception as exc:  # noqa: BLE001 - missing ffmpeg, timeout or undecodable media
        detail = str(getattr(exc, "stderr", "") or "").strip()[-300:]
        logger.warning("forensic_artifact_failed analysis=%s artifact=%s error=%s %s", analysis_id, name,
            type(exc).__name__, detail)
        raise WorkflowError(503, "The forensic artifact could not be generated from this media") from exc
    media_type, stem = FORENSIC_ARTIFACTS[name]
    return content, media_type, f"{stem}-{analysis_id}.{name.rsplit('.', 1)[1]}"


def explain_model_run(session: Session, user: dict, analysis_id: str, run_id: str, time_seconds: float | None) -> dict:
    """Occlusion (and Grad-CAM where supported) for one detector run, regenerated from retained media.

    Same access as the media. Nothing is stored; the detector is re-run on masked copies only.
    """
    from deeptrace.score_explain import ExplainError, explain_run
    from deeptrace.storage import resolve_media
    analysis = _require(session, user, analysis_id)
    run = next((item for item in analysis.model_runs if item.id == run_id), None)
    if run is None:
        raise WorkflowError(404, "Model run not found")
    if run.status != "functional":
        raise WorkflowError(409, "This detector did not complete, so there is no score to explain.")
    path = resolve_media(media_path(session, user, analysis_id))
    if path is None:
        raise WorkflowError(404, "Media not found")
    try:
        result = explain_run(
            media=path, media_kind=analysis.media_files[0].media_kind, model_name=run.model_name,
            modality=run.modality, threshold=run.threshold, samples=_samples_out(run.sample_scores),
            time_seconds=time_seconds, development_mock=bool((run.run_metadata or {}).get("development_mock")),
        )
    except ExplainError as exc:
        logger.info("score_explain_refused analysis=%s run=%s status=%s", analysis_id, run_id, exc.status_code)
        raise WorkflowError(exc.status_code, exc.detail) from exc
    return {"run_id": run.id, **result}


def review_finding(session: Session, user: dict, analysis_id: str, finding_id: str, disposition: str, comment: str) -> dict:
    if disposition not in DISPOSITIONS:
        raise WorkflowError(422, "Unknown disposition")
    analysis = _require(session, user, analysis_id)
    if analysis.status != SCREENING:
        raise WorkflowError(409, "This case has a created report. Recreate the report to change it.")
    if not can_review_finding(user, analysis):
        raise WorkflowError(403, "You cannot review findings on this analysis")
    finding = next((item for item in analysis.findings if item.id == finding_id), None)
    if finding is None:
        raise WorkflowError(404, "Finding not found")
    previous = finding.human_disposition
    review = FindingReview(
        id=str(uuid4()), finding_id=finding.id, actor_id=str(user["sub"]),
        previous_value=previous, new_value=disposition, comment=comment.strip(),
        created_at=datetime.now(timezone.utc),
    )
    finding.human_disposition = disposition
    finding.reviews.append(review)
    _audit(session, str(user["sub"]), "FINDING_REVIEWED", "finding", finding.id, {
        "previous_value": previous, "new_value": disposition, "analysis_id": analysis.id,
    })
    session.flush()
    return _finding_out(finding)


def add_comment(session: Session, user: dict, analysis_id: str, body: str, finding_id: str | None, parent_id: str | None, timestamp_seconds: float | None) -> dict:
    analysis = _require(session, user, analysis_id)
    text = body.strip()
    if not text:
        raise WorkflowError(422, "Comment cannot be empty")
    if finding_id and finding_id not in {item.id for item in analysis.findings}:
        raise WorkflowError(404, "Finding not found")
    if parent_id and parent_id not in {item.id for item in analysis.comments}:
        raise WorkflowError(404, "Comment not found")
    comment = Comment(
        id=str(uuid4()), analysis_id=analysis.id, finding_id=finding_id, parent_id=parent_id,
        author=str(user["sub"]), author_role=canonical_role(str(user["role"])), body=text,
        timestamp_seconds=timestamp_seconds, mentions=mentions_in(text), resolved=False,
        created_at=datetime.now(timezone.utc),
    )
    session.add(comment)
    _audit(session, str(user["sub"]), "COMMENT_CREATED", "comment", comment.id, {"analysis_id": analysis.id})
    _notify_mentions(session, user, analysis, comment.mentions)
    return _comment_out(comment)


def resolve_comment(session: Session, user: dict, analysis_id: str, comment_id: str, resolved: bool) -> dict:
    analysis = _require(session, user, analysis_id)
    comment = next((item for item in analysis.comments if item.id == comment_id), None)
    if comment is None:
        raise WorkflowError(404, "Comment not found")
    role = canonical_role(str(user["role"]))
    if comment.author != user["sub"] and role != "administrator":
        raise WorkflowError(403, "Only the author or an administrator can resolve this thread")
    comment.resolved = resolved
    return _comment_out(comment)


def get_report(session: Session, user: dict, analysis_id: str) -> dict:
    analysis = _require(session, user, analysis_id)
    return _report_out(analysis.report)


def save_report(session: Session, user: dict, analysis_id: str, sections: dict) -> dict:
    analysis = _require(session, user, analysis_id)
    _require_editor(user, analysis)
    report = analysis.report
    original = _ai_baseline(report)
    merged = {}
    for key in SECTION_KEYS:
        incoming = sections.get(key) or {}
        base, current = _section(original, key), _section(report.current_body, key)
        text = str(incoming.get("text", current["text"]))
        origin = base["origin"] if text == base["text"] else (
            current["origin"] if text == current["text"] else "human")
        merged[key] = {"text": text, "origin": origin}
    if merged != report.current_body:
        report.current_body = merged
        flag_modified(report, "current_body")
        report.updated_at = datetime.now(timezone.utc)
        session.add(ReportRevision(
            id=str(uuid4()), report_id=report.id, author=str(user["sub"]), kind="human_edit",
            body=merged, created_at=report.updated_at,
        ))
        _audit(session, str(user["sub"]), "REPORT_EDITED", "report", report.id, {"analysis_id": analysis.id})
    session.flush()
    session.refresh(report)
    return _report_out(report)


def report_diff(session: Session, user: dict, analysis_id: str) -> list[dict]:
    analysis = _require(session, user, analysis_id)
    report = analysis.report
    diffs = []
    baseline = _ai_baseline(report)
    still = bool(analysis.media_files) and analysis.media_files[0].media_kind == "image"
    for key, label in SECTIONS:
        if still and key == "audio_findings":
            continue  # a still image has no audio
        if still and key == "video_findings":
            label = "Image findings"
        ai_text = _section(baseline, key)["text"]
        current = _section(report.current_body, key)
        diffs.append({
            "section": key, "label": label, "ai_text": ai_text, "current_text": current["text"],
            "changed": ai_text != current["text"], "current_origin": current["origin"],
        })
    return diffs


def restore_revision(session: Session, user: dict, analysis_id: str, revision_id: str) -> dict:
    analysis = _require(session, user, analysis_id)
    _require_editor(user, analysis)
    report = analysis.report
    revision = session.get(ReportRevision, revision_id)
    if revision is None or revision.report_id != report.id:
        raise WorkflowError(404, "Revision not found")
    report.current_body = revision.body
    flag_modified(report, "current_body")
    report.updated_at = datetime.now(timezone.utc)
    session.add(ReportRevision(
        id=str(uuid4()), report_id=report.id, author=str(user["sub"]), kind="restore",
        body=revision.body, created_at=report.updated_at,
    ))
    _audit(session, str(user["sub"]), "REPORT_EDITED", "report", report.id, {"restored_from": revision_id})
    return _report_out(report)


def create_report(session: Session, user: dict, analysis_id: str) -> dict:
    """The case investigator creates the report from the current draft. It is then listed under Reports."""
    analysis = _require(session, user, analysis_id)
    _require_editor(user, analysis)
    analysis.status = REPORTED
    analysis.report.status = "created"
    if analysis.legacy_report_id:
        # Creating the report publishes the saved report: it appears under Reports and its PDF can be generated.
        from deeptrace.report_store import publish_report
        try:
            publish_report(settings.report_db_path, analysis.legacy_report_id, str(user["sub"]))
        except (OSError, sqlite3.Error) as exc:
            raise WorkflowError(503, "The report could not be created; try again.") from exc
    _audit(session, str(user["sub"]), "REPORT_CREATED", "report", analysis.report.id, {"analysis_id": analysis.id})
    return _detail(analysis)


def reopen_report(session: Session, user: dict, analysis_id: str) -> dict:
    """Return a case with a created report to screening so the investigator can recreate the report."""
    analysis = _require(session, user, analysis_id)
    if canonical_role(str(user["role"])) != "investigator" or analysis.owner.username != user.get("sub"):
        raise WorkflowError(403, "Only the case investigator can recreate this report")
    if analysis.status != REPORTED:
        raise WorkflowError(409, "This case has no created report to recreate")
    analysis.status = SCREENING
    analysis.report.status = "draft"
    if analysis.legacy_report_id:
        from deeptrace.report_store import unpublish_report
        try:
            unpublish_report(settings.report_db_path, analysis.legacy_report_id)
        except (OSError, sqlite3.Error) as exc:
            raise WorkflowError(503, "The report could not be reopened; try again.") from exc
    _audit(session, str(user["sub"]), "REPORT_REOPENED", "report", analysis.report.id, {"analysis_id": analysis.id})
    return _detail(analysis)


def ask(session: Session, user: dict, analysis_id: str, question: str, history: list[dict] | None = None,
        media_time: float | None = None) -> dict:
    analysis = _require(session, user, analysis_id)
    media = analysis.media_files[0] if analysis.media_files else None
    original = analysis.report.ai_original if analysis.report and analysis.report.ai_original else {}
    excerpt = "\n".join(
        f"{key}: {original[key]['text']}"
        for key in ("automated_screening_results", "audio_findings", "video_findings")
        if key in original and isinstance(original[key], dict)
    )
    context = {
        "findings": [_assistant_finding(item) for item in analysis.findings],
        "media_path": _assistant_media_path(media),
        "content_type": media.content_type if media else None,
        "report_excerpt": excerpt,
        "history": [{"role": turn["role"], "text": turn["text"]} for turn in (history or [])],
        # What each detector checks and how it scored, the media facts, and the player position (assistant_context).
        "detectors": [detector_summary(run) for run in analysis.model_runs],
        "media": media_facts(media, analysis.model_runs),
        "media_time": media_time,
        # Model-free forensic checks (audio continuity, structure, provenance), so the assistant can answer about them.
        "forensics": _case_record(analysis, "forensics"),
    }
    user_id = str(user["sub"])
    usage.check(session, user_id)
    meter = usage.Meter()
    if settings.assistant_provider == "bedrock":
        result = _bedrock_answer(session, analysis, media, question, context, meter)
    else:
        model = _assistant()
        result = model.answer(question, context)
        meter.add(*getattr(model, "last_usage", (0, 0)))
    if usage.metered():
        usage.record(session, user_id, analysis.id, result.get("provider", "rules"), meter)
        result["usage"] = usage.status(session, user_id)
    return result


def assistant_usage(session: Session, user: dict) -> dict:
    return usage.status(session, str(user["sub"]))


def _assistant_media_path(media: MediaFile | None) -> str | None:
    """Local copy of the recording for media-aware assistants; the rules assistant never reads it."""
    if media is None or settings.assistant_provider == "rules":
        return None
    from deeptrace.storage import resolve_media
    path = resolve_media(media.storage_key)
    return str(path) if path else None


def _assistant():
    if settings.assistant_provider == "gemini" and settings.gemini_api_key:
        from deeptrace.ml.gemini_assistant import GeminiCaseAssistant
        return GeminiCaseAssistant(settings.gemini_api_key, settings.gemini_model)
    return assistant


def _bedrock_answer(
    session: Session, analysis: Analysis, media: MediaFile | None, question: str, context: dict, meter: usage.Meter,
) -> dict:
    """Video model describes the recording once (cached); answer model replies from that and the case record."""
    from deeptrace.ml.bedrock_assistant import (
        TIMELINE_PROMPT_VERSION, BedrockCaseAssistant, NovaVideoObserver, bedrock_client, frame_jpeg, video_block,
    )
    try:
        client = meter.wrap(bedrock_client(settings.bedrock_region or settings.aws_region))
    except Exception as exc:  # boto3 missing or no credentials/region
        logger.info("bedrock_client_unavailable %s", type(exc).__name__)
        return assistant.answer(question, context)
    observer = NovaVideoObserver(client, settings.bedrock_video_model)
    from deeptrace.storage import s3_uri
    video = video_block(context["media_path"], context["content_type"], s3_uri(media.storage_key)) if media else None
    context["video"] = video
    if video is not None and media is not None:
        context["observations"] = _media_observations(session, analysis, media, observer, video, TIMELINE_PROMPT_VERSION)
    position = context.get("media_time")
    if media is not None and media.media_kind == "video" and isinstance(position, (int, float)):
        # The exact frame the investigator is looking at, so "this frame" is answered from the picture itself.
        if media.duration_seconds:
            position = min(position, max(0.0, media.duration_seconds - 0.05))
        jpeg = frame_jpeg(context.get("media_path"), position, settings.ffmpeg_path)
        if jpeg:
            context["frame"] = {"seconds": position, "jpeg": jpeg}
    return BedrockCaseAssistant(client, settings.bedrock_answer_model, observer).answer(question, context)


def _media_observations(session: Session, analysis: Analysis, media: MediaFile, observer, video: dict, version: str) -> dict | None:
    cached = session.scalar(select(MediaObservation).where(
        MediaObservation.analysis_id == analysis.id, MediaObservation.media_sha256 == media.sha256,
        MediaObservation.model_id == observer.model_id, MediaObservation.prompt_version == version,
    ).order_by(MediaObservation.created_at.desc()).limit(1))
    if cached is not None:
        return cached.observations
    try:
        observations = observer.timeline(video)
    except Exception as exc:  # Bedrock errors: answer without a timeline and try again on the next question
        logger.info("bedrock_timeline_unavailable %s", type(exc).__name__)
        return None
    session.add(MediaObservation(
        id=str(uuid4()), analysis_id=analysis.id, media_sha256=media.sha256, model_id=observer.model_id,
        prompt_version=version, observations=observations, created_at=datetime.now(timezone.utc),
    ))
    session.flush()
    return observations


def list_audit(session: Session, user: dict, analysis_id: str | None) -> list[dict]:
    role = canonical_role(str(user["role"]))
    events = list(session.scalars(select(AuditEvent).order_by(AuditEvent.timestamp.desc()).limit(500)))
    if analysis_id:
        analysis = _require(session, user, analysis_id)
        related = {analysis.id, analysis.report.id}
        related.update(item.id for item in analysis.findings)
        related.update(item.id for item in analysis.comments)
        events = [
            event for event in events
            if event.entity_id in related or (event.event_metadata or {}).get("analysis_id") == analysis.id
        ]
    elif role == "investigator":
        owned = set(session.scalars(select(Analysis.id).join(User).where(User.username == user["sub"])))
        events = [
            event for event in events
            if event.entity_id in owned or (event.event_metadata or {}).get("analysis_id") in owned
        ]
    elif role != "administrator":
        raise WorkflowError(403, "Audit history is not available for this role")
    return [_audit_out(event) for event in events[:200]]


def model_info() -> dict:
    return {
        "video_model": settings.video_model,
        "video_configured": bool(settings.efficientnet_command if settings.video_model == "efficientnetb4" else settings.effort_command),
        "scene_model": "community_forensics",
        "scene_configured": bool(settings.scene_command),
        "audio_model": settings.audio_model,
        "audio_configured": bool(settings.nes2net_command if settings.audio_model == "nes2net" else settings.aasist_command),
        "supplementary_methods": [
            {"task": "GAN artifacts (video)", "model": "CNNDetection ResNet-50", "configured": bool(settings.gan_artifact_command), "kind": "detector"},
            {"task": "Vocoder artifacts (audio)", "model": "LFCC-LCNN (ASVspoof DF)", "configured": bool(settings.vocoder_artifact_command), "kind": "detector"},
            {"task": "Micro-expression intervals", "model": "SOFTNet (CASME micro s1)", "configured": bool(settings.micro_expression_command), "kind": "interval_spotter"},
        ],
        "tab_voice_detectors": {tab: list(settings.voice_detectors(tab)) for tab in ("audio", "video")},
        "decision_threshold": settings.decision_threshold,
        "face_decision_rule": settings.efficientnet_decision_rule if settings.video_model == "efficientnetb4" else "default_0_5",
        "face_decision_threshold": EFFICIENTNET_RULES[settings.efficientnet_decision_rule][0] if settings.video_model == "efficientnetb4" else 0.5,
        "calibration_version": ", ".join(_calibration_versions()) or None,
        "threshold_policy": settings.threshold_policy,
        "calibrated_thresholds": _calibrated_thresholds() if settings.threshold_policy == "calibrated_fpr_cap_0_05" else [],
        "preprocessing": {
            "video": f"jpeg every {settings.frame_interval_seconds}s, max {settings.max_frames} frames",
            "audio": "mono 16 kHz PCM when extracted from video",
            "image": "uploaded still passed unchanged as one frame",
        },
        "limitation": LIMITATION,
        "note": ("Calibrated probabilities come from versioned calibrations fitted on public benchmark data; each carries a "
                 "95% interval, an evidence-strength label and assumes a 50% prior unless configured. Where a calibrated "
                 "threshold is stricter than 0.5 it replaces the 0.5 rule; Community Forensics uses 0.70. Scores are never changed."
                 if _calibration_versions() else
                 "Calibrated probability is omitted until a calibration procedure is fitted and versioned for the checkpoint."),
    }


# Optional detectors that are skipped, not reported, when their command is not configured.
_OPTIONAL_DETECTOR_COMMANDS = {
    "gan_artifacts": "gan_artifact_command",
    "vocoder_artifacts": "vocoder_artifact_command",
    "micro_expression": "micro_expression_command",
}


def detectors_not_run(analysis: Analysis) -> list[str]:
    """Selectable detectors this case did not run that can still run on its media.

    Empty when the case predates detector ids, since what already ran cannot then be told apart.
    """
    from deeptrace.screening import detectors_for_kind, detectors_run
    if not analysis.media_files:
        return []
    techniques = [check.get("technique") for run in analysis.model_runs
        for check in (run.run_metadata or {}).get("review_checks", []) if isinstance(check, dict)]
    ran = detectors_run([((run.run_metadata or {}).get("detector_id"), (run.run_metadata or {}).get("task"))
        for run in analysis.model_runs], techniques)
    if ran is None:
        return []
    return [item for item in detectors_for_kind(analysis.media_files[0].media_kind) if item not in ran
        and (item not in _OPTIONAL_DETECTOR_COMMANDS or getattr(settings, _OPTIONAL_DETECTOR_COMMANDS[item]))]


def additional_run_target(session: Session, user: dict, analysis_id: str, detectors: list[str]) -> dict:
    """Check that the investigator may add these detectors to the case; returns what running them needs."""
    analysis = _require(session, user, analysis_id)
    _require_editor(user, analysis)
    chosen = list(dict.fromkeys(item.strip() for item in detectors if item.strip()))
    if not chosen:
        raise WorkflowError(422, "Select at least one model to run.")
    available = detectors_not_run(analysis)
    refused = [item for item in chosen if item not in available]
    if refused:
        raise WorkflowError(422, f"These models already ran or cannot run on this case: {', '.join(refused)}.")
    if not analysis.legacy_report_id:
        raise WorkflowError(409, "This case has no stored screening report, so models cannot be added to it.")
    media = analysis.media_files[0]
    return {"detectors": chosen, "storage_key": media.storage_key, "filename": media.filename,
        "content_type": media.content_type, "media_kind": media.media_kind,
        "legacy_report_id": analysis.legacy_report_id, "owner": analysis.owner.username}


def append_model_runs(session: Session, user: dict, analysis_id: str, *, report: AdvisoryReport,
                      components: list, review_checks: list, detectors: list[str]) -> dict:
    """Add the results of detectors run after screening to the case, and refresh the AI draft.

    ``report`` is the merged screening report (every run so far). Sections the investigator has not
    edited follow the new AI draft; edited sections are kept. ``ai_original`` is never modified: the new
    AI draft is appended as an ``ai_generated`` revision.
    """
    analysis = _require(session, user, analysis_id)
    _require_editor(user, analysis)
    if any(item not in detectors_not_run(analysis) for item in detectors):
        raise WorkflowError(409, "These models were already added to this case. Reload the case.")
    now = datetime.now(timezone.utc)
    holder = next((run for run in analysis.model_runs if "screening" in (run.run_metadata or {})), None)
    holder = holder or (analysis.model_runs[0] if analysis.model_runs else None)
    new_runs: list[ModelRun] = []
    created = _record_components(session, analysis, report, components, now, case_records=False, runs=new_runs)
    holder = holder or (new_runs[0] if new_runs else None)
    if holder is not None:
        metadata = dict(holder.run_metadata or {})
        if report.screening is not None:
            metadata["screening"] = report.screening.model_dump(mode="json")
        if review_checks:
            metadata["review_checks"] = [*metadata.get("review_checks", []),
                *(item.model_dump(mode="json") for item in review_checks)]
        holder.run_metadata = metadata
        flag_modified(holder, "run_metadata")
    findings = {item.id: item for item in [*analysis.findings, *created]}
    body = _draft_report(report, list(findings.values()))
    row = analysis.report
    baseline = _ai_baseline(row)
    current = row.current_body
    merged = {key: body[key] if _section(current, key)["text"] == _section(baseline, key)["text"] else _section(current, key)
              for key in SECTION_KEYS}
    session.add(ReportRevision(
        id=str(uuid4()), report_id=row.id, author="deeptrace", kind="ai_generated", body=body, created_at=now,
    ))
    if merged != current:
        row.current_body = merged
        flag_modified(row, "current_body")
        row.updated_at = now
        if merged != body:
            # The investigator's edits were kept on top of the new AI draft: record that state too.
            session.add(ReportRevision(
                id=str(uuid4()), report_id=row.id, author="deeptrace", kind="ai_merged", body=merged, created_at=now,
            ))
    analysis.updated_at = now
    _audit(session, str(user["sub"]), "MODELS_ADDED", "analysis", analysis.id,
        {"detectors": detectors, "finding_count": len(created)})
    _audit(session, str(user["sub"]), "REPORT_GENERATED", "report", row.id, {"analysis_id": analysis.id})
    session.flush()
    session.expire_all()
    return _detail(_require(session, user, analysis_id))


def _ai_baseline(report: Report) -> dict:
    """The latest AI-generated draft: ``ai_original`` unless models were added to the case since."""
    revisions = [item for item in report.revisions if item.kind == "ai_generated"]
    if not revisions:
        return report.ai_original
    return max(revisions, key=lambda item: _when(item.created_at)).body


def analysis_ids_for_reports(session: Session, legacy_report_ids: list[str]) -> dict[str, str]:
    """Case id for each saved report id that has one. Callers have already checked access to the reports."""
    if not legacy_report_ids:
        return {}
    rows = session.execute(select(Analysis.legacy_report_id, Analysis.id).where(
        Analysis.legacy_report_id.in_(legacy_report_ids)))
    return {legacy: case_id for legacy, case_id in rows}


def delete_analysis_for_report(session: Session, user: dict, legacy_report_id: str) -> list[str]:
    analysis = session.scalar(
        select(Analysis).where(Analysis.legacy_report_id == legacy_report_id).options(
            selectinload(Analysis.owner), selectinload(Analysis.media_files), selectinload(Analysis.model_runs),
            selectinload(Analysis.findings).selectinload(Finding.reviews),
            selectinload(Analysis.findings).selectinload(Finding.attribution),
            selectinload(Analysis.comments), selectinload(Analysis.report).selectinload(Report.revisions),
            selectinload(Analysis.assignments),
        )
    )
    if analysis is None:
        return []
    if canonical_role(str(user["role"])) != "administrator" and analysis.owner.username != user["sub"]:
        raise WorkflowError(403, "Only the report owner can delete it")
    _audit(session, str(user["sub"]), "REPORT_DELETED", "analysis", analysis.id, {"legacy_report_id": legacy_report_id})
    return _purge_analysis(session, analysis)


def delete_analysis(session: Session, user: dict, analysis_id: str) -> tuple[list[str], str | None]:
    """Delete a case from the workspace with its records. Returns its media keys and legacy report id."""
    analysis = _require(session, user, analysis_id)
    if canonical_role(str(user["role"])) != "administrator" and analysis.owner.username != user["sub"]:
        raise WorkflowError(403, "Only the case owner can delete it")
    legacy_report_id = analysis.legacy_report_id
    _audit(session, str(user["sub"]), "ANALYSIS_DELETED", "analysis", analysis.id, {"legacy_report_id": legacy_report_id})
    return _purge_analysis(session, analysis), legacy_report_id


def _purge_analysis(session: Session, analysis: Analysis) -> list[str]:
    paths = [item.storage_key for item in analysis.media_files]
    for comment in analysis.comments:
        comment.parent_id = None
        comment.finding_id = None
        comment.report_id = None
    session.flush()
    for comment in list(analysis.comments):
        session.delete(comment)
    for finding in analysis.findings:
        for review in list(finding.reviews):
            session.delete(review)
        if finding.attribution:
            session.delete(finding.attribution)
    session.flush()
    for finding in list(analysis.findings):
        session.delete(finding)
    for run in list(analysis.model_runs):
        session.delete(run)
    if analysis.report:
        for revision in list(analysis.report.revisions):
            session.delete(revision)
        session.delete(analysis.report)
    for assignment in list(analysis.assignments):
        session.delete(assignment)
    for observation in session.scalars(select(MediaObservation).where(MediaObservation.analysis_id == analysis.id)):
        session.delete(observation)
    from deeptrace.workflow.conversations import delete_for_analysis
    delete_for_analysis(session, analysis.id)
    for media in list(analysis.media_files):
        session.delete(media)
    session.delete(analysis)
    return paths


def list_users(session: Session, user: dict) -> list[dict]:
    _require_admin(user)
    return [display_user(item) for item in session.scalars(select(User).order_by(User.username))]


def create_user(session: Session, actor: dict, username: str, password: str, role: str, display_name: str) -> dict:
    _require_admin(actor)
    if role not in ROLES:
        raise WorkflowError(422, "Unknown role")
    if session.scalar(select(User).where(User.username == username)):
        raise WorkflowError(409, "That username already exists")
    created = User(
        id=str(uuid4()), username=username, display_name=display_name or username,
        password_hash=hash_password(password), role_name=role, active=True,
        created_at=datetime.now(timezone.utc),
    )
    session.add(created)
    session.flush()
    return display_user(created)


def update_user_role(session: Session, actor: dict, username: str, role: str) -> dict:
    _require_admin(actor)
    if role not in ROLES:
        raise WorkflowError(422, "Unknown role")
    account = session.scalar(select(User).where(User.username == username))
    if account is None:
        raise WorkflowError(404, "User not found")
    account.role_name = role
    return display_user(account)


def authenticate_directory_user(session: Session, username: str, password: str) -> str | None:
    account = session.scalar(select(User).where(User.username == username, User.active.is_(True)))
    if account is None or not account.password_hash:
        return None
    from deeptrace.workflow.access import verify_password
    if not verify_password(password, account.password_hash):
        return None
    return account.role_name


def _notify_mentions(session: Session, user: dict, analysis: Analysis, mentions: list[str] | None,
                     skip: frozenset[str] | set[str] = frozenset()) -> None:
    names = [name for name in (mentions or []) if name not in skip]
    notifications.queue(session, notifications.mentioned(str(user["sub"]), analysis.id),
        usernames=names, exclude=str(user["sub"]))


def _ensure_user(session: Session, username: str, role: str) -> User:
    account = session.scalar(select(User).where(User.username == username))
    if account:
        return account
    stored = canonical_role(role)
    if stored not in ROLES:
        stored = "investigator"
    account = User(
        id=str(uuid4()), username=username, display_name=username, password_hash=None,
        role_name=stored, active=True, created_at=datetime.now(timezone.utc),
    )
    session.add(account)
    session.flush()
    return account


def _require(session: Session, user: dict, analysis_id: str) -> Analysis:
    analysis = session.scalar(
        select(Analysis).where(Analysis.id == analysis_id).options(
            selectinload(Analysis.owner), selectinload(Analysis.media_files),
            selectinload(Analysis.model_runs), selectinload(Analysis.findings).selectinload(Finding.reviews),
            selectinload(Analysis.findings).selectinload(Finding.attribution),
            selectinload(Analysis.comments), selectinload(Analysis.report).selectinload(Report.revisions),
        )
    )
    if analysis is None or not can_read(user, analysis):
        raise WorkflowError(404, "Analysis not found")
    return analysis


def _require_editor(user: dict, analysis: Analysis) -> None:
    if canonical_role(str(user["role"])) != "investigator" or analysis.owner.username != user.get("sub"):
        raise WorkflowError(403, "Only the case investigator can edit this draft")
    if analysis.status not in EDITABLE_STATUSES:
        raise WorkflowError(409, "This report has been created. Recreate the report to edit it.")


def _require_admin(user: dict) -> None:
    if canonical_role(str(user["role"])) != "administrator":
        raise WorkflowError(403, "Administrator access required")


def _visible_ids(session: Session, user: dict) -> set[str]:
    role = canonical_role(str(user["role"]))
    stmt = select(Analysis.id)
    if role == "investigator":
        stmt = stmt.join(User).where(User.username == user["sub"])
    elif role != "administrator":
        return set()
    return set(session.scalars(stmt))


def _summaries(session: Session, user: dict, *, statuses: list[str], owner: str | None = None) -> list[dict]:
    stmt = select(Analysis).where(Analysis.status.in_(statuses)).options(
        selectinload(Analysis.owner), selectinload(Analysis.media_files), selectinload(Analysis.findings),
    ).order_by(Analysis.created_at.desc())
    if owner:
        stmt = stmt.join(User).where(User.username == owner)
    rows = []
    for analysis in session.scalars(stmt).unique():
        if can_read(user, analysis):
            rows.append(_summary(analysis))
    return rows


def _load_many(session: Session, ids: set[str]) -> list[Analysis]:
    stmt = select(Analysis).where(Analysis.id.in_(ids)).options(
        selectinload(Analysis.owner), selectinload(Analysis.media_files), selectinload(Analysis.findings),
    ).order_by(Analysis.created_at.desc())
    return list(session.scalars(stmt).unique())


def _summary(analysis: Analysis) -> dict:
    media = analysis.media_files[0] if analysis.media_files else None
    return {
        "id": analysis.id, "title": analysis.title, "status": analysis.status,
        "owner": analysis.owner.username, "media_kind": media.media_kind if media else "audio",
        "created_at": analysis.created_at, "finding_count": len(analysis.findings),
        "legacy_report_id": analysis.legacy_report_id,
    }


def _detail(analysis: Analysis) -> dict:
    media = analysis.media_files[0]
    payload = _summary(analysis)
    payload.update({
        "media": {
            "filename": media.filename, "media_kind": media.media_kind, "content_type": media.content_type,
            "size_bytes": media.size_bytes, "sha256": media.sha256, "duration_seconds": media.duration_seconds,
            "container": media.container,
        },
        "model_runs": [_model_run_out(item) for item in analysis.model_runs],
        "findings": [_finding_out(item) for item in sorted(analysis.findings, key=_finding_order)],
        "comments": [_comment_out(item) for item in sorted(analysis.comments, key=lambda item: _when(item.created_at))],
        "limitation": LIMITATION,
        "development_mock": any(bool((item.run_metadata or {}).get("development_mock")) for item in analysis.model_runs),
        "review_checks": [check for item in analysis.model_runs for check in (item.run_metadata or {}).get("review_checks", [])],
        # Absent on analyses recorded before targeted screening / the forensic panel.
        "screening": _case_record(analysis, "screening"),
        "forensics": _case_record(analysis, "forensics"),
        "detectors_not_run": detectors_not_run(analysis),
    })
    return payload


def _case_record(analysis: Analysis, key: str):
    for item in analysis.model_runs:
        value = (item.run_metadata or {}).get(key)
        if value is not None:
            return value
    return None


def _calibration_versions() -> list[str]:
    from deeptrace.ml.calibration import CalibrationRegistry
    return CalibrationRegistry.load(settings.calibration_dir).versions()


def _calibrated_thresholds() -> list[dict]:
    from deeptrace.ml.calibration import CalibrationRegistry
    return CalibrationRegistry.load(settings.calibration_dir).thresholds()


def _model_run_out(item: ModelRun) -> dict:
    return {
        "id": item.id, "modality": item.modality, "model_name": item.model_name,
        "model_version": item.model_version, "checkpoint": item.checkpoint,
        "preprocessing_version": item.preprocessing_version, "status": item.status,
        "threshold": item.threshold, "raw_score": item.raw_score,
        "calibrated_probability": item.calibrated_probability, "calibration_version": item.calibration_version,
        "calibration": (item.run_metadata or {}).get("calibration"),
        "notes": item.notes or [], "development_mock": bool((item.run_metadata or {}).get("development_mock")),
        "coverage": (item.run_metadata or {}).get("coverage"),
        "coverage_limited": bool((item.run_metadata or {}).get("coverage_limited")),
        "samples": _samples_out(item.sample_scores),
        "detector_id": (item.run_metadata or {}).get("detector_id"),
        "task": (item.run_metadata or {}).get("task"),
        "threshold_source": (item.run_metadata or {}).get("threshold_source"),
    }


def _samples_out(stored) -> list[dict]:
    samples = []
    for sample in stored or []:
        if not isinstance(sample, dict) or not isinstance(sample.get("raw_score"), (int, float)):
            continue
        start = sample.get("start_time")
        if not isinstance(start, (int, float)):
            continue
        end = sample.get("end_time")
        samples.append({"start_time": float(start), "end_time": float(end) if isinstance(end, (int, float)) else None,
                        "raw_score": float(sample["raw_score"])})
    return sorted(samples, key=lambda item: item["start_time"])


def _finding_out(item: Finding) -> dict:
    attribution = None
    if item.attribution:
        attribution = {
            "method": item.attribution.method, "available": item.attribution.available,
            "summary": item.attribution.summary, "metadata": item.attribution.artifact_metadata or {},
        }
    return {
        "id": item.id, "modality": item.modality, "start_time": item.start_time, "end_time": item.end_time,
        "model_name": item.model_name, "model_version": item.model_version,
        "preprocessing_version": item.preprocessing_version, "raw_logits": item.raw_logits,
        "raw_score": item.raw_score, "normalized_score": item.normalized_score,
        "calibrated_probability": item.calibrated_probability, "threshold": item.threshold,
        "predicted_class": item.predicted_class, "attribution_method": item.attribution_method,
        "score_scope": item.score_scope, "human_disposition": item.human_disposition,
        "attribution": attribution,
        "reviews": [{
            "id": review.id, "actor_id": review.actor_id, "previous_value": review.previous_value,
            "new_value": review.new_value, "comment": review.comment, "created_at": review.created_at,
        } for review in sorted(item.reviews, key=lambda review: _when(review.created_at))],
    }


def _comment_out(item: Comment) -> dict:
    return {
        "id": item.id, "author": item.author, "author_role": item.author_role, "body": item.body,
        "finding_id": item.finding_id, "parent_id": item.parent_id, "timestamp_seconds": item.timestamp_seconds,
        "mentions": item.mentions or [], "resolved": item.resolved, "created_at": item.created_at,
    }


def _report_out(report: Report) -> dict:
    return {
        "id": report.id, "analysis_id": report.analysis_id, "status": report.status,
        # The latest AI draft. The stored column keeps the first one; earlier drafts are revisions.
        "ai_original": _ai_baseline(report), "current": report.current_body,
        "revisions": [{
            "id": item.id, "author": item.author, "kind": item.kind, "created_at": item.created_at,
        } for item in sorted(report.revisions, key=lambda item: _when(item.created_at))],
    }


def _audit_out(event: AuditEvent) -> dict:
    return {
        "id": event.id, "actor_id": event.actor_id, "action": event.action,
        "entity_type": event.entity_type, "entity_id": event.entity_id,
        "timestamp": event.timestamp, "metadata": event.event_metadata or {},
    }


def _assistant_finding(item: Finding) -> dict:
    metadata = item.attribution.artifact_metadata if item.attribution and item.attribution.artifact_metadata else {}
    windows = metadata.get("windows") if isinstance(metadata, dict) else None
    stored = []
    if isinstance(windows, list):
        for window in windows:
            if isinstance(window, dict) and {"start", "end", "score_delta"} <= window.keys():
                stored.append({
                    "start": window["start"], "end": window["end"], "score_delta": window["score_delta"],
                    "fill": window.get("fill"),
                })
    return {
        "id": item.id, "modality": item.modality, "start_time": item.start_time, "end_time": item.end_time,
        "raw_score": item.raw_score, "human_disposition": item.human_disposition,
        "attribution_method": item.attribution_method,
        "windows": stored,
        "fill_rankings_agree": metadata.get("fill_rankings_agree") if isinstance(metadata, dict) else None,
    }


def _explain(modality: str, attribution: dict) -> dict:
    from deeptrace.ml.explainers import AASISTTemporalOcclusionExplainer, EfficientNetGradCAMExplainer
    payload = attribution or {}
    if modality == "video":
        return EfficientNetGradCAMExplainer().explain(payload)
    temporal = AASISTTemporalOcclusionExplainer().explain(payload)
    if temporal["available"]:
        return temporal
    return AASISTAudioAttribution().explain(
        temporal=payload.get("temporal_relevance"),
        spectral=payload.get("spectral_relevance"),
        attention=payload.get("graph_attention"),
    )


def _preprocessing(modality: str, media_kind: str | None = None) -> str:
    if modality == "video" and media_kind == "image":
        return "still-single-frame"  # the uploaded still is passed unchanged as one frame; no sampling
    if modality == "video":
        return f"jpeg@{settings.frame_interval_seconds}s/max{settings.max_frames}"
    return "pcm-16k-mono"


TASK_LABELS = {
    "face_manipulation": "Face manipulation",
    "synthetic_video": "Synthetic video",
    "audio_spoof": "Synthetic audio",
}


def _task_label(task: str | None, media_kind: str | None, fallback: str) -> str:
    """Screening-question name; the synthetic_video question is about a synthetic image on a still."""
    if task == "synthetic_video" and media_kind == "image":
        return "Synthetic image"
    return TASK_LABELS.get(task or "", fallback)


def _finding_order(item: Finding) -> tuple:
    return (item.start_time, item.modality, item.model_name, item.id)


def _finding_runs(findings: list[Finding]) -> list[dict]:
    """Group per-window findings into contiguous spans per model, keeping the case numbering."""
    runs: list[dict] = []
    for number, item in enumerate(sorted(findings, key=_finding_order), start=1):
        end = item.end_time if item.end_time is not None else item.start_time
        run = next((entry for entry in reversed(runs) if entry["model"] == item.model_name), None)
        if run and item.start_time <= run["end"] + 0.05:
            run["numbers"].append(number)
            run["end"] = max(run["end"], end)
            run["peak"] = max(run["peak"], item.raw_score)
            continue
        runs.append({
            "model": item.model_name, "modality": item.modality, "start": item.start_time, "end": end,
            "peak": item.raw_score, "threshold": item.threshold, "numbers": [number],
        })
    return sorted(runs, key=lambda entry: entry["start"])


def _numbers(values: list[int]) -> str:
    if len(values) == 1:
        return f"Finding {values[0]}"
    spans: list[list[int]] = []
    for value in values:
        if spans and value == spans[-1][-1] + 1:
            spans[-1].append(value)
        else:
            spans.append([value])
    return "Findings " + ", ".join(str(span[0]) if len(span) == 1 else f"{span[0]}–{span[-1]}" for span in spans)


def _draft_report(report: AdvisoryReport, findings: list[Finding]) -> dict[str, dict]:
    """The AI draft. Every sentence is a recorded value or a rule applied to one; nothing is interpreted."""
    still = report.media.media_kind == "image"

    def lines(modality: str) -> str:
        if still and modality == "audio":
            return ""  # a still image has no audio
        runs = [run for run in _finding_runs(findings) if run["modality"] == modality]
        if not runs:
            return ("The image did not reach a decision threshold." if still
                    else "No sample reached a decision threshold.") + " This does not establish authenticity."
        if still:
            return "\n".join(
                f"{_numbers(run['numbers'])}: {run['model']}, model score {run['peak']:.3f} at or above the "
                f"{run['threshold']:.2f} decision threshold." for run in runs
            )
        return "\n".join(
            f"{_numbers(run['numbers'])}, {_clock(run['start'])}–{_clock(run['end'])}: {run['model']}, "
            f"{len(run['numbers'])} {'sample' if len(run['numbers']) == 1 else 'samples'} at or above the "
            f"{run['threshold']:.2f} decision threshold; peak model score {run['peak']:.3f}."
            for run in runs
        )

    def task_of(item) -> str:
        return _task_label(item.task, report.media.media_kind, item.component.capitalize())

    def score_of(item):
        return item.raw_score if item.raw_score is not None else item.synthetic_confidence

    def rule(item) -> str:
        if item.threshold is None:
            return "no decision threshold recorded"
        state = "validated" if item.threshold_validated else "development rule, not validated"
        statistic = item.flag_rule or item.aggregation_method or 'model score'
        return f"{statistic} ≥ {item.threshold:g} ({state})"

    def model_line(item) -> str:
        return (f"{task_of(item)}: {item.detector_name or item.model_name}, version {item.model_version}; "
                f"checkpoint {item.checkpoint or 'not reported'}; decision rule {rule(item)}; status {item.status}.")

    def result_line(item) -> str:
        score = score_of(item)
        if item.status != "functional" or score is None:
            return f"{task_of(item)}: no score ({item.status})."
        samples = item.samples or []
        at_or_above = sum(1 for sample in samples if item.threshold is not None and sample.raw_score >= item.threshold)
        met = any(a.code.startswith("ELEVATED_") for a in item.anomalies)
        parts = [f"model score {score:.3f}",
                 f"threshold {item.threshold:g}" if item.threshold is not None else "no threshold recorded"]
        if item.flag_score is not None and item.flag_rule not in (None, "any_sample"):
            parts.append(f"flag statistic ({item.flag_rule}) {item.flag_score:.3f}")
        if samples and not still:
            parts.append(f"{at_or_above} of {len(samples)} samples at or above threshold")
        cov = item.coverage or {}
        if cov.get("mode") == "face_alignment_v1":
            parts.append(("aligned face scored" if cov.get("frames_scored") else "no aligned face scored") if still
                         else f"{cov.get('frames_scored')} of {cov.get('frames_sampled')} sampled frames scored")
        parts.append("decision rule met" if met else "decision rule not met")
        return f"{task_of(item)} ({item.detector_name or item.model_name}): " + "; ".join(parts) + "."

    scope = report.screening
    request = [f"Examination scope: {report.examination_scope}"]
    if scope is not None:
        request.append("Screening questions selected:")
        request += [f"{TASK_QUESTIONS[task]} Detectors: {', '.join(scope.detectors_by_task.get(task) or ['none'])}."
                    for task in scope.tasks_requested]
        if scope.tasks_not_screened:
            request.append("Not screened (not selected):")
            request += [f"{TASK_SUBJECTS[task].capitalize()}." for task in scope.tasks_not_screened]

    media = report.media
    evidence = "\n".join([
        f"File: {media.filename}",
        f"Media type: {media.media_kind}; container {media.container or 'not reported'}",
        f"Size: {media.size_bytes} bytes ({media.size_bytes / 1_000_000:.1f} MB)",
        f"Duration: {'not available' if media.duration_seconds is None else f'{media.duration_seconds:.2f} s'}",
        f"SHA-256 at receipt: {media.sha256}",
        "Chain of custody: not tracked by DeepTrace. The hash identifies the received bytes only.",
    ])

    models = "\n".join(model_line(item) for item in report.components)
    if report.review_checks:
        models += "\nSupplementary measurements (not manipulation classifiers):\n" + "\n".join(
            f"{item.title}: {item.method} ({item.version}); status {item.status}." for item in report.review_checks)
    if report.forensics:
        models += "\nFile structure and metadata checks (facts only, no score):\n" + "\n".join(
            f"{item.title}: {item.tool} ({item.version}); status {item.status}." for item in report.forensics)

    results = "\n".join(result_line(item) for item in report.components) or "No detector ran."
    body = {
        "analysis_information": "\n".join(request),
        "media_information": evidence,
        "models_used": models,
        "automated_screening_results": results,
        "video_findings": lines("video"),
        "audio_findings": lines("audio"),
        "investigator_assessment": "",
        "items_requiring_additional_review": "",
        "limitations": "\n".join(report.limitations),
        "reviewer_notes": "",
        **{key: "" for key, _label in ADMIN_SECTIONS},
    }
    return {
        key: {"text": text, "origin": "human" if key in HUMAN_SECTIONS else "ai"}
        for key, text in body.items()
    }


def _when(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def _clock(value: float | None) -> str:
    if value is None:
        return "—"
    minutes, seconds = divmod(max(value, 0), 60)
    return f"{int(minutes):02d}:{seconds:04.1f}"


def _audit(session: Session, actor: str, action: str, entity_type: str, entity_id: str, metadata: dict) -> None:
    session.add(AuditEvent(
        id=str(uuid4()), actor_id=actor, action=action, entity_type=entity_type,
        entity_id=entity_id, timestamp=datetime.now(timezone.utc), event_metadata=metadata,
    ))
