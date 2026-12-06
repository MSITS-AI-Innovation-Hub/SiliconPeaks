"""Workflow HTTP API. Authorization is enforced in the service layer."""

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse, Response
from sqlalchemy.orm import Session

from deeptrace.auth import require_user
from deeptrace.db.session import get_session
from deeptrace.workflow.access import WorkflowError
from deeptrace.workflow.schemas import (
    ConversationIn, ConversationOut,
    AccountOverview, AdminEnabledIn, AdminInviteIn, AdminReassignIn, AdminRoleIn, AnalysisDetail, AnalysisSummary, AssistantIn, AssistantOut, AssistantUsageOut, AuditOut, CommentIn, CommentOut,
    DashboardOut, DispositionIn, ExplainIn, ExplanationOut, FindingOut, ModelInfo, ReportOut, ReportSave, RestoreIn,
    PreferencesOut, PreferencesUpdate, RoleUpdate, SectionDiff, UsageDay, UserIn, UserOut,
)
from deeptrace.workflow import account, admin, conversations, service

router = APIRouter()


def _call(action):
    try:
        return action()
    except WorkflowError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc


@router.get("/v1/dashboard", response_model=DashboardOut)
def workflow_dashboard(user: dict = Depends(require_user), session: Session = Depends(get_session)) -> dict:
    return service.dashboard(session, user)


@router.get("/v1/queue", response_model=list[AnalysisSummary])
def workflow_queue(user: dict = Depends(require_user), session: Session = Depends(get_session)) -> list[dict]:
    return service.queue(session, user)


@router.get("/v1/search", response_model=list[AnalysisSummary])
def workflow_search(q: str, user: dict = Depends(require_user), session: Session = Depends(get_session)) -> list[dict]:
    return _call(lambda: service.search(session, user, q))


@router.get("/v1/analyses/{analysis_id}", response_model=AnalysisDetail)
def workflow_analysis(analysis_id: str, user: dict = Depends(require_user), session: Session = Depends(get_session)) -> dict:
    return _call(lambda: service.get_analysis(session, user, analysis_id))


@router.get("/v1/analyses/{analysis_id}/media")
def workflow_media(analysis_id: str, user: dict = Depends(require_user), session: Session = Depends(get_session)) -> FileResponse:
    from deeptrace.storage import resolve_media
    media = resolve_media(_call(lambda: service.media_path(session, user, analysis_id)))
    if media is None:
        raise HTTPException(status_code=404, detail="Media not found")
    return FileResponse(media, filename=media.name)


@router.get("/v1/analyses/{analysis_id}/forensics/{artifact}")
def workflow_forensic_artifact(analysis_id: str, artifact: str, user: dict = Depends(require_user),
                               session: Session = Depends(get_session)) -> Response:
    """keyframes.zip, spectrogram.png or spectrogram-track.png, generated on demand with the same access rules as the media."""
    content, media_type, filename = _call(lambda: service.forensic_artifact(session, user, analysis_id, artifact))
    return Response(content, media_type=media_type, headers={
        "Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "no-store"})


@router.post("/v1/analyses/{analysis_id}/model-runs/{run_id}/explain", response_model=ExplanationOut)
def workflow_explain_run(analysis_id: str, run_id: str, body: ExplainIn, user: dict = Depends(require_user),
                         session: Session = Depends(get_session)) -> dict:
    """Re-run one detector on masked copies of the media and return how each mask moved its score."""
    return _call(lambda: service.explain_model_run(session, user, analysis_id, run_id, body.time_seconds))


@router.post("/v1/analyses/{analysis_id}/findings/{finding_id}/reviews", response_model=FindingOut)
def workflow_review(
    analysis_id: str, finding_id: str, body: DispositionIn,
    user: dict = Depends(require_user), session: Session = Depends(get_session),
) -> dict:
    return _call(lambda: service.review_finding(session, user, analysis_id, finding_id, body.disposition, body.comment))


@router.post("/v1/analyses/{analysis_id}/comments", response_model=CommentOut)
def workflow_comment(
    analysis_id: str, body: CommentIn, user: dict = Depends(require_user), session: Session = Depends(get_session),
) -> dict:
    return _call(lambda: service.add_comment(
        session, user, analysis_id, body.body, body.finding_id, body.parent_id, body.timestamp_seconds,
    ))


@router.post("/v1/analyses/{analysis_id}/comments/{comment_id}/resolve", response_model=CommentOut)
def workflow_resolve(
    analysis_id: str, comment_id: str, resolved: bool = True,
    user: dict = Depends(require_user), session: Session = Depends(get_session),
) -> dict:
    return _call(lambda: service.resolve_comment(session, user, analysis_id, comment_id, resolved))


@router.get("/v1/analyses/{analysis_id}/report", response_model=ReportOut)
def workflow_report(analysis_id: str, user: dict = Depends(require_user), session: Session = Depends(get_session)) -> dict:
    return _call(lambda: service.get_report(session, user, analysis_id))


@router.put("/v1/analyses/{analysis_id}/report", response_model=ReportOut)
def workflow_save_report(
    analysis_id: str, body: ReportSave, user: dict = Depends(require_user), session: Session = Depends(get_session),
) -> dict:
    return _call(lambda: service.save_report(session, user, analysis_id, {key: value.model_dump() for key, value in body.sections.items()}))


@router.get("/v1/analyses/{analysis_id}/report/diff", response_model=list[SectionDiff])
def workflow_diff(analysis_id: str, user: dict = Depends(require_user), session: Session = Depends(get_session)) -> list[dict]:
    return _call(lambda: service.report_diff(session, user, analysis_id))


@router.post("/v1/analyses/{analysis_id}/report/restore", response_model=ReportOut)
def workflow_restore(
    analysis_id: str, body: RestoreIn, user: dict = Depends(require_user), session: Session = Depends(get_session),
) -> dict:
    return _call(lambda: service.restore_revision(session, user, analysis_id, body.revision_id))


@router.post("/v1/analyses/{analysis_id}/report/create", response_model=AnalysisDetail)
def workflow_create_report(analysis_id: str, user: dict = Depends(require_user), session: Session = Depends(get_session)) -> dict:
    return _call(lambda: service.create_report(session, user, analysis_id))


@router.post("/v1/analyses/{analysis_id}/report/reopen", response_model=AnalysisDetail)
def workflow_reopen_report(analysis_id: str, user: dict = Depends(require_user), session: Session = Depends(get_session)) -> dict:
    return _call(lambda: service.reopen_report(session, user, analysis_id))


@router.post("/v1/analyses/{analysis_id}/assistant", response_model=AssistantOut)
def workflow_assistant(
    analysis_id: str, body: AssistantIn, user: dict = Depends(require_user), session: Session = Depends(get_session),
) -> dict:
    return _call(lambda: service.ask(session, user, analysis_id, body.question, [turn.model_dump() for turn in body.history],
                                    media_time=body.media_time))


@router.get("/v1/assistant/conversations", response_model=list[ConversationOut])
def assistant_conversations(user: dict = Depends(require_user), session: Session = Depends(get_session)) -> list[dict]:
    return _call(lambda: conversations.list_conversations(session, user))


@router.put("/v1/assistant/conversations/{conversation_id}", response_model=ConversationOut)
def save_assistant_conversation(conversation_id: str, body: ConversationIn, user: dict = Depends(require_user),
                                session: Session = Depends(get_session)) -> dict:
    if not 0 < len(conversation_id) <= 64:
        raise HTTPException(422, "Invalid conversation ID")
    return _call(lambda: conversations.save_conversation(session, user, conversation_id, body.model_dump()))


@router.delete("/v1/assistant/conversations/{conversation_id}", status_code=204)
def delete_assistant_conversation(conversation_id: str, user: dict = Depends(require_user),
                                  session: Session = Depends(get_session)) -> Response:
    _call(lambda: conversations.delete_conversation(session, user, conversation_id))
    return Response(status_code=204)


@router.get("/v1/assistant/usage", response_model=AssistantUsageOut)
def workflow_assistant_usage(user: dict = Depends(require_user), session: Session = Depends(get_session)) -> dict:
    return service.assistant_usage(session, user)


@router.get("/v1/me/overview", response_model=AccountOverview)
def my_overview(user: dict = Depends(require_user), session: Session = Depends(get_session)) -> dict:
    return account.overview(session, user)


@router.get("/v1/me/usage", response_model=list[UsageDay])
def my_usage(days: int = Query(14, ge=1, le=account.MAX_USAGE_DAYS), user: dict = Depends(require_user),
             session: Session = Depends(get_session)) -> list[dict]:
    return account.usage_history(session, user, days)


@router.get("/v1/me/preferences", response_model=PreferencesOut)
def my_preferences(user: dict = Depends(require_user), session: Session = Depends(get_session)) -> dict:
    return account.preferences(session, user)


@router.patch("/v1/me/preferences", response_model=PreferencesOut)
def update_my_preferences(body: PreferencesUpdate, user: dict = Depends(require_user),
                          session: Session = Depends(get_session)) -> dict:
    return account.update_preferences(session, user, body)


@router.get("/v1/audit", response_model=list[AuditOut])
def workflow_audit(
    analysis_id: str | None = None, user: dict = Depends(require_user), session: Session = Depends(get_session),
) -> list[dict]:
    return _call(lambda: service.list_audit(session, user, analysis_id))


@router.get("/v1/settings/models", response_model=ModelInfo)
def workflow_models(user: dict = Depends(require_user)) -> dict:
    return service.model_info()


@router.get("/v1/users", response_model=list[UserOut])
def workflow_users(user: dict = Depends(require_user), session: Session = Depends(get_session)) -> list[dict]:
    return _call(lambda: service.list_users(session, user))


@router.post("/v1/users", response_model=UserOut)
def workflow_create_user(body: UserIn, user: dict = Depends(require_user), session: Session = Depends(get_session)) -> dict:
    return _call(lambda: service.create_user(session, user, body.username, body.password, body.role, body.display_name))


@router.patch("/v1/users/{username}", response_model=UserOut)
def workflow_update_user(
    username: str, body: RoleUpdate, user: dict = Depends(require_user), session: Session = Depends(get_session),
) -> dict:
    return _call(lambda: service.update_user_role(session, user, username, body.role))


# ---- Administrator console (every handler checks the administrator role in deeptrace.workflow.admin) ----

@router.get("/v1/admin/overview")
def admin_overview(days: int = Query(30, ge=1, le=admin.MAX_PERIOD_DAYS), user: dict = Depends(require_user),
                   session: Session = Depends(get_session)) -> dict:
    return _call(lambda: admin.overview(session, user, days))


@router.get("/v1/admin/people")
def admin_people(user: dict = Depends(require_user), session: Session = Depends(get_session)) -> dict:
    return _call(lambda: admin.people(session, user))


@router.post("/v1/admin/people")
def admin_invite(body: AdminInviteIn, user: dict = Depends(require_user), session: Session = Depends(get_session)) -> dict:
    return _call(lambda: admin.invite(session, user, body.username, body.email, body.role, body.name))


@router.put("/v1/admin/people/{username}/role", status_code=204)
def admin_set_role(username: str, body: AdminRoleIn, user: dict = Depends(require_user),
                   session: Session = Depends(get_session)) -> Response:
    _call(lambda: admin.set_role(session, user, username, body.role))
    return Response(status_code=204)


@router.put("/v1/admin/people/{username}/enabled", status_code=204)
def admin_set_enabled(username: str, body: AdminEnabledIn, user: dict = Depends(require_user),
                      session: Session = Depends(get_session)) -> Response:
    _call(lambda: admin.set_enabled(session, user, username, body.enabled))
    return Response(status_code=204)


@router.post("/v1/admin/people/{username}/sign-out", status_code=204)
def admin_sign_out(username: str, user: dict = Depends(require_user), session: Session = Depends(get_session)) -> Response:
    _call(lambda: admin.sign_out(session, user, username))
    return Response(status_code=204)


@router.get("/v1/admin/cases")
def admin_cases(user: dict = Depends(require_user), session: Session = Depends(get_session)) -> list[dict]:
    return _call(lambda: admin.cases(session, user))


@router.post("/v1/admin/cases/{analysis_id}/reassign")
def admin_reassign(analysis_id: str, body: AdminReassignIn, user: dict = Depends(require_user),
                   session: Session = Depends(get_session)) -> dict:
    return _call(lambda: admin.reassign(session, user, analysis_id, body.username))


@router.get("/v1/admin/detectors")
def admin_detectors(user: dict = Depends(require_user), session: Session = Depends(get_session)) -> list[dict]:
    return _call(lambda: admin.detectors(session, user))


@router.get("/v1/admin/assistant")
def admin_assistant(days: int = Query(30, ge=1, le=admin.MAX_PERIOD_DAYS), user: dict = Depends(require_user),
                    session: Session = Depends(get_session)) -> dict:
    return _call(lambda: admin.assistant_usage(session, user, days))


def _audit_filters(actor: str | None, action: str | None, since: datetime | None, until: datetime | None,
                   q: str | None) -> dict:
    return {"actor": actor or None, "action": action or None, "since": since, "until": until, "query": q or None}


@router.get("/v1/admin/audit")
def admin_audit(actor: str | None = None, action: str | None = None, since: datetime | None = None,
                until: datetime | None = None, q: str | None = Query(None, max_length=200),
                limit: int = Query(50, ge=1, le=200), offset: int = Query(0, ge=0),
                user: dict = Depends(require_user), session: Session = Depends(get_session)) -> dict:
    return _call(lambda: admin.audit(session, user, limit=limit, offset=offset, **_audit_filters(actor, action, since, until, q)))


@router.get("/v1/admin/audit.csv")
def admin_audit_csv(actor: str | None = None, action: str | None = None, since: datetime | None = None,
                    until: datetime | None = None, q: str | None = Query(None, max_length=200),
                    user: dict = Depends(require_user), session: Session = Depends(get_session)) -> Response:
    body = _call(lambda: admin.audit_csv(session, user, **_audit_filters(actor, action, since, until, q)))
    return Response(body, media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": 'attachment; filename="deeptrace-audit.csv"'})
