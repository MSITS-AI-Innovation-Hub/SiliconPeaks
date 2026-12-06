"""The signed-in user's own account: preferences, activity, usage history and limits.

Everything here is scoped to ``user["sub"]``. Passwords are not handled here: in Cognito mode the browser
changes them directly with Cognito, and environment accounts are managed by deployment config.
"""

from datetime import date, datetime, timedelta, timezone

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from deeptrace.config import settings
from deeptrace.db.models import (
    Analysis, AssistantUsage, AuditEvent, Comment, FindingReview, MediaFile, ReportRevision, User, UserPreferences,
)
from deeptrace.workflow import usage
from deeptrace.workflow.access import REPORTED, SCREENING, can_read, canonical_role
from deeptrace.workflow.schemas import PreferencesOut, PreferencesUpdate

RECENT_EVENTS = 10
MAX_USAGE_DAYS = 90


def _utc(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _stored(session: Session, username: str) -> UserPreferences | None:
    return session.get(UserPreferences, username)


def preferences(session: Session, user: dict) -> dict:
    row = _stored(session, str(user["sub"]))
    saved = row.preferences if row and isinstance(row.preferences, dict) else {}
    defaults = PreferencesOut()
    # Drop unknown keys and any stored value that no longer validates, field by field.
    merged = defaults.model_dump()
    for key in merged:
        if key in saved:
            try:
                merged[key] = PreferencesOut(**{key: saved[key]}).model_dump()[key]
            except ValueError:
                pass
    return merged


def update_preferences(session: Session, user: dict, update: PreferencesUpdate) -> dict:
    username = str(user["sub"])
    current = preferences(session, user)
    current.update(update.model_dump(exclude_none=True))
    row = _stored(session, username)
    if row is None:
        session.add(UserPreferences(username=username, preferences=current, updated_at=datetime.now(timezone.utc)))
    else:
        row.preferences = current
        row.updated_at = datetime.now(timezone.utc)
    session.flush()
    return current


def wants_email(session: Session, username: str) -> bool:
    row = _stored(session, username)
    if row is None or not isinstance(row.preferences, dict):
        return True
    return row.preferences.get("email_notifications", True) is not False


def _activity(session: Session, username: str) -> dict:
    owned = select(Analysis.id).join(User, Analysis.owner_id == User.id).where(User.username == username)

    def count(statement) -> int:
        return int(session.scalar(statement) or 0)

    return {
        "open_cases": count(select(func.count()).select_from(Analysis).where(
            Analysis.id.in_(owned), Analysis.status == SCREENING)),
        "reported_cases": count(select(func.count()).select_from(Analysis).where(
            Analysis.id.in_(owned), Analysis.status == REPORTED)),
        "comments": count(select(func.count()).select_from(Comment).where(Comment.author == username)),
        "finding_reviews": count(select(func.count()).select_from(FindingReview).where(FindingReview.actor_id == username)),
        "report_edits": count(select(func.count()).select_from(ReportRevision).where(ReportRevision.author == username)),
        "media_files": count(select(func.count()).select_from(MediaFile).where(MediaFile.analysis_id.in_(owned))),
        "storage_bytes": count(select(func.coalesce(func.sum(MediaFile.size_bytes), 0)).where(MediaFile.analysis_id.in_(owned))),
    }


def _recent_events(session: Session, user: dict) -> list[dict]:
    events = list(session.scalars(
        select(AuditEvent).where(AuditEvent.actor_id == str(user["sub"]))
        .order_by(AuditEvent.timestamp.desc()).limit(RECENT_EVENTS)
    ))
    ids = set()
    for event in events:
        metadata = event.event_metadata or {}
        analysis_id = metadata.get("analysis_id") or (event.entity_id if event.entity_type == "analysis" else None)
        if analysis_id:
            ids.add(str(analysis_id))
    analyses = {item.id: item for item in session.scalars(select(Analysis).where(Analysis.id.in_(ids)))} if ids else {}
    out = []
    for event in events:
        metadata = event.event_metadata or {}
        analysis_id = metadata.get("analysis_id") or (event.entity_id if event.entity_type == "analysis" else None)
        analysis = analyses.get(str(analysis_id)) if analysis_id else None
        readable = analysis is not None and can_read(user, analysis)
        out.append({
            "id": event.id, "action": event.action, "entity_type": event.entity_type,
            # A deleted or no-longer-visible case keeps its event but loses the link and title.
            "analysis_id": analysis.id if readable else None,
            "analysis_title": analysis.title if readable else None,
            "timestamp": _utc(event.timestamp),
        })
    return out


def _limits() -> dict:
    metered = usage.metered()
    return {
        "max_upload_mb": settings.max_upload_mb,
        "max_frames": settings.max_frames,
        # Employee tokens use this lifetime; Cognito sets its own, read from the token in the browser.
        "session_minutes": settings.token_minutes if settings.auth_mode == "employee" else None,
        "assistant_metered": metered,
        "assistant_provider": settings.assistant_provider,
        "assistant_messages_per_minute": (settings.assistant_messages_per_minute or None) if metered else None,
        "email_enabled": settings.email_backend != "disabled",
    }


def _deployment(session: Session) -> dict:
    since = datetime.now(timezone.utc) - usage.WINDOW
    tokens, messages, users = session.execute(
        select(
            func.coalesce(func.sum(AssistantUsage.input_tokens + AssistantUsage.output_tokens), 0),
            func.count(), func.count(func.distinct(AssistantUsage.user_id)),
        ).where(AssistantUsage.created_at >= since)
    ).one()
    return {
        "auth_mode": settings.auth_mode if settings.auth_enabled else "disabled",
        "deployment_mode": settings.deployment_mode,
        "email_backend": settings.email_backend,
        "assistant_global_daily_tokens": settings.assistant_global_daily_tokens or None,
        "assistant_tokens_used_24h": int(tokens or 0),
        "assistant_messages_24h": int(messages or 0),
        "assistant_active_users_24h": int(users or 0),
        "known_users": int(session.scalar(select(func.count()).select_from(User)) or 0),
    }


def overview(session: Session, user: dict) -> dict:
    username = str(user["sub"])
    account = session.scalar(select(User).where(User.username == username))
    role = canonical_role(str(user["role"]))
    return {
        "username": username,
        "role": str(user["role"]),
        "auth_mode": str(user.get("auth_mode") or settings.auth_mode),
        # Users get a row on their first upload; before that there is no join date to show.
        "member_since": _utc(account.created_at) if account and account.created_at else None,
        "activity": _activity(session, username),
        "recent_events": _recent_events(session, user),
        "limits": _limits(),
        "deployment": _deployment(session) if role == "administrator" else None,
    }


def usage_history(session: Session, user: dict, days: int, today: date | None = None) -> list[dict]:
    """Assistant messages and tokens per UTC day, oldest first, including days with no use."""
    days = max(1, min(days, MAX_USAGE_DAYS))
    today = today or datetime.now(timezone.utc).date()
    start = today - timedelta(days=days - 1)
    since = datetime(start.year, start.month, start.day, tzinfo=timezone.utc)
    rows = session.execute(
        select(AssistantUsage.created_at, AssistantUsage.input_tokens + AssistantUsage.output_tokens)
        .where(AssistantUsage.user_id == str(user["sub"]), AssistantUsage.created_at >= since)
    ).all()
    buckets = {(start + timedelta(days=offset)).isoformat(): [0, 0] for offset in range(days)}
    for created_at, tokens in rows:
        key = _utc(created_at).date().isoformat()
        if key in buckets:
            buckets[key][0] += 1
            buckets[key][1] += int(tokens or 0)
    return [{"date": key, "messages": value[0], "tokens": value[1]} for key, value in buckets.items()]
