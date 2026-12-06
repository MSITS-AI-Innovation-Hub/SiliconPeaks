"""Administrator console: deployment-wide metrics, people, cases, detectors, assistant usage and audit.

Every entry point checks the administrator role first. Aggregation happens in Python over bounded queries
so the same code runs on SQLite (development) and Postgres (deployment) without dialect-specific SQL.
"""

from __future__ import annotations

import csv
import io
import re
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from uuid import uuid4

from sqlalchemy import func, select
from sqlalchemy.orm import Session, selectinload

from deeptrace import report_store
from deeptrace.config import settings
from deeptrace.db.models import (
    Analysis, AssistantUsage, AuditEvent, Comment, Finding, FindingReview, MediaFile, ModelRun, User,
)
from deeptrace.db.session import ROLES
from deeptrace.workflow import cognito_admin, usage
from deeptrace.workflow.access import REPORTED, SCREENING, WorkflowError, canonical_role

STALE_DAYS = 7
SYSTEM_ACTORS = {"deeptrace", "local-development"}
MAX_PERIOD_DAYS = 365
MAX_AUDIT_EXPORT = 10_000
USERNAME = re.compile(r"^[A-Za-z0-9._@+-]{1,128}$")
EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def require_admin(user: dict) -> None:
    if canonical_role(str(user["role"])) != "administrator":
        raise WorkflowError(403, "Administrator access required")


def _utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _audit(session: Session, actor: str, action: str, entity_type: str, entity_id: str, metadata: dict) -> None:
    session.add(AuditEvent(
        id=str(uuid4()), actor_id=actor, action=action, entity_type=entity_type,
        entity_id=entity_id[:36], timestamp=_now(), event_metadata=metadata,
    ))


# ---------------------------------------------------------------- overview

def _days(start: date, count: int) -> list[str]:
    return [(start + timedelta(days=offset)).isoformat() for offset in range(count)]


def overview(session: Session, user: dict, days: int = 30) -> dict:
    require_admin(user)
    days = max(1, min(days, MAX_PERIOD_DAYS))
    now = _now()
    today = now.date()
    start_day = today - timedelta(days=days - 1)
    since = datetime(start_day.year, start_day.month, start_day.day, tzinfo=timezone.utc)
    previous = since - timedelta(days=days)

    statuses = Counter(dict(session.execute(select(Analysis.status, func.count()).group_by(Analysis.status)).all()))
    created = [_utc(value) for value in session.scalars(select(Analysis.created_at).where(Analysis.created_at >= previous))]
    events = session.execute(
        select(AuditEvent.action, AuditEvent.actor_id, AuditEvent.timestamp).where(AuditEvent.timestamp >= previous)
    ).all()
    reviews = [_utc(value) for value in session.scalars(select(FindingReview.created_at).where(FindingReview.created_at >= previous))]

    def split(values: list[datetime | None]) -> tuple[list[datetime], int]:
        current = [value for value in values if value and value >= since]
        return current, sum(1 for value in values if value and previous <= value < since)

    opened_now, opened_before = split(created)
    reviews_now, reviews_before = split(reviews)
    reports = [_utc(stamp) for action, _actor, stamp in events if action == "REPORT_CREATED"]
    reports_now, reports_before = split(reports)
    actors_now = {actor for _a, actor, stamp in events if actor not in SYSTEM_ACTORS and _utc(stamp) >= since}
    actors_before = {actor for _a, actor, stamp in events if actor not in SYSTEM_ACTORS and _utc(stamp) < since}

    daily = {key: {"date": key, "opened": 0, "reports": 0, "reviews": 0} for key in _days(start_day, days)}
    for field, values in (("opened", opened_now), ("reports", reports_now), ("reviews", reviews_now)):
        for value in values:
            bucket = daily.get(value.date().isoformat())
            if bucket:
                bucket[field] += 1

    media_mix = dict(session.execute(select(MediaFile.media_kind, func.count()).group_by(MediaFile.media_kind)).all())
    storage = int(session.scalar(select(func.coalesce(func.sum(MediaFile.size_bytes), 0))) or 0)
    decisions = dict(session.execute(
        select(FindingReview.new_value, func.count()).where(FindingReview.created_at >= since).group_by(FindingReview.new_value)
    ).all())
    findings_total = int(session.scalar(select(func.count()).select_from(Finding)) or 0)
    findings_unreviewed = int(session.scalar(
        select(func.count()).select_from(Finding).join(Analysis).where(
            Finding.human_disposition.is_(None), Analysis.status == SCREENING)
    ) or 0)

    window_start = now - usage.WINDOW
    tokens_24h = int(session.scalar(
        select(func.coalesce(func.sum(AssistantUsage.input_tokens + AssistantUsage.output_tokens), 0))
        .where(AssistantUsage.created_at >= window_start)
    ) or 0)

    return {
        "days": days,
        "kpis": {
            "cases_total": sum(statuses.values()),
            "cases_open": int(statuses.get(SCREENING, 0)),
            "cases_reported": int(statuses.get(REPORTED, 0)),
            "cases_opened": len(opened_now), "cases_opened_previous": opened_before,
            "reports_created": len(reports_now), "reports_created_previous": reports_before,
            "reviews": len(reviews_now), "reviews_previous": reviews_before,
            "active_users": len(actors_now), "active_users_previous": len(actors_before),
            "findings_total": findings_total,
            "findings_unreviewed_open": findings_unreviewed,
            "storage_bytes": storage,
            "media_files": int(sum(media_mix.values())),
            "assistant_tokens_24h": tokens_24h,
            "assistant_global_daily_tokens": settings.assistant_global_daily_tokens or None,
        },
        "daily": list(daily.values()),
        "media_mix": {str(key): int(value) for key, value in media_mix.items()},
        "review_decisions": {str(key): int(value) for key, value in decisions.items()},
        "attention": _attention(session, now),
    }


def _attention(session: Session, now: datetime) -> list[dict]:
    """Open cases that have waited longest, preferring those with findings nobody has reviewed."""
    rows = session.scalars(
        select(Analysis).where(Analysis.status == SCREENING)
        .options(selectinload(Analysis.owner), selectinload(Analysis.findings))
        .order_by(Analysis.created_at).limit(200)
    ).all()
    items = []
    for analysis in rows:
        age = (now - _utc(analysis.created_at)).days
        unreviewed = sum(1 for finding in analysis.findings if finding.human_disposition is None)
        if age < STALE_DAYS and not unreviewed:
            continue
        reasons = []
        if age >= STALE_DAYS:
            reasons.append(f"Open {age} days")
        if unreviewed:
            reasons.append(f"{unreviewed} unreviewed {'finding' if unreviewed == 1 else 'findings'}")
        items.append({
            "id": analysis.id, "title": analysis.title, "owner": analysis.owner.username,
            "age_days": age, "unreviewed": unreviewed, "reasons": reasons,
        })
    items.sort(key=lambda item: (item["age_days"] < STALE_DAYS, -item["unreviewed"], -item["age_days"]))
    return items[:8]


# ---------------------------------------------------------------- people

def _activity_by_user(session: Session) -> dict[str, dict]:
    stats: dict[str, dict] = defaultdict(lambda: {
        "open_cases": 0, "reported_cases": 0, "reviews": 0, "comments": 0,
        "assistant_tokens_30d": 0, "storage_bytes": 0, "last_active": None,
    })
    for username, status, count in session.execute(
        select(User.username, Analysis.status, func.count()).join(Analysis, Analysis.owner_id == User.id)
        .group_by(User.username, Analysis.status)
    ):
        if status == SCREENING:
            stats[username]["open_cases"] += int(count)
        elif status == REPORTED:
            stats[username]["reported_cases"] += int(count)
    for username, count in session.execute(select(FindingReview.actor_id, func.count()).group_by(FindingReview.actor_id)):
        stats[username]["reviews"] = int(count)
    for username, count in session.execute(select(Comment.author, func.count()).group_by(Comment.author)):
        stats[username]["comments"] = int(count)
    for username, total in session.execute(
        select(AssistantUsage.user_id, func.sum(AssistantUsage.input_tokens + AssistantUsage.output_tokens))
        .where(AssistantUsage.created_at >= _now() - timedelta(days=30)).group_by(AssistantUsage.user_id)
    ):
        stats[username]["assistant_tokens_30d"] = int(total or 0)
    for username, total in session.execute(
        select(User.username, func.sum(MediaFile.size_bytes)).join(Analysis, Analysis.owner_id == User.id)
        .join(MediaFile, MediaFile.analysis_id == Analysis.id).group_by(User.username)
    ):
        stats[username]["storage_bytes"] = int(total or 0)
    for username, latest in session.execute(select(AuditEvent.actor_id, func.max(AuditEvent.timestamp)).group_by(AuditEvent.actor_id)):
        stats[username]["last_active"] = _utc(latest)
    return stats


def people(session: Session, user: dict) -> dict:
    require_admin(user)
    stats = _activity_by_user(session)
    names = report_store.display_names(settings.report_db_path)
    me = str(user["sub"])
    error = None
    if cognito_admin.available():
        source = "cognito"
        try:
            identities = cognito_admin.list_people()
        except cognito_admin.CognitoAdminError as exc:
            error = exc.detail
            identities = []
        manageable = error is None
    else:
        source = "directory"
        identities = _directory_identities(session)
        manageable = True
    known = {person["username"] for person in identities}
    # People who left records but are not in the identity source (deleted Cognito users, earlier accounts).
    for username in sorted(set(stats) - known - SYSTEM_ACTORS):
        account = session.scalar(select(User).where(User.username == username))
        identities.append({
            "username": username, "email": None, "email_verified": False, "name": None,
            "enabled": False if source == "cognito" and not error else bool(account.active if account else True),
            "status": "NOT_IN_DIRECTORY" if not error else None,
            "created_at": _utc(account.created_at).isoformat() if account and account.created_at else None,
            "role": canonical_role(account.role_name) if account else "investigator",
            "managed": False,
        })
    out = []
    for person in identities:
        username = person["username"]
        out.append({
            **{"managed": manageable and person.get("managed", True)},
            **person,
            "display_name": names.get(username) or person.get("name") or username,
            "is_self": username == me,
            **stats.get(username, _activity_by_user_default()),
        })
    out.sort(key=lambda item: (not item["enabled"], item["display_name"].lower()))
    return {"source": source, "manage_error": error, "people": out, "groups": list(cognito_admin.ROLE_GROUPS)}


def _activity_by_user_default() -> dict:
    return {"open_cases": 0, "reported_cases": 0, "reviews": 0, "comments": 0,
            "assistant_tokens_30d": 0, "storage_bytes": 0, "last_active": None}


def _directory_identities(session: Session) -> list[dict]:
    """Employee mode: environment accounts (not editable here) plus directory accounts with passwords."""
    identities = []
    for username, role in ((settings.employee_username, "investigator"), (settings.admin_username, "administrator")):
        if username:
            identities.append({"username": username, "email": settings.email_addresses.get(username), "email_verified": False,
                "name": None, "enabled": True, "status": "CONFIGURED", "created_at": None, "role": role, "managed": False})
    env = {item["username"] for item in identities}
    for account in session.scalars(select(User).where(User.password_hash.is_not(None)).order_by(User.username)):
        if account.username in env:
            continue
        identities.append({"username": account.username, "email": settings.email_addresses.get(account.username),
            "email_verified": False, "name": account.display_name, "enabled": account.active,
            "status": "ACTIVE" if account.active else "DISABLED",
            "created_at": _utc(account.created_at).isoformat() if account.created_at else None,
            "role": canonical_role(account.role_name), "managed": True})
    return identities


def _guard_self(user: dict, username: str, what: str) -> None:
    if username == str(user["sub"]):
        raise WorkflowError(409, f"You can’t {what} your own account. Ask another administrator.")


def _directory_account(session: Session, username: str) -> User:
    account = session.scalar(select(User).where(User.username == username, User.password_hash.is_not(None)))
    if account is None:
        raise WorkflowError(404, "Only directory accounts can be changed here; environment accounts are set in configuration.")
    return account


def _cognito(action):
    try:
        return action()
    except cognito_admin.CognitoAdminError as exc:
        raise WorkflowError(exc.status_code, exc.detail) from exc


def set_role(session: Session, user: dict, username: str, role: str) -> None:
    require_admin(user)
    if role not in ROLES:
        raise WorkflowError(422, "Unknown role")
    _guard_self(user, username, "change the role of")
    if cognito_admin.available():
        _cognito(lambda: cognito_admin.set_role(username, role))
    else:
        _directory_account(session, username).role_name = role
    _audit(session, str(user["sub"]), "USER_ROLE_CHANGED", "user", username, {"username": username, "role": role})


def set_enabled(session: Session, user: dict, username: str, enabled: bool) -> None:
    require_admin(user)
    _guard_self(user, username, "disable" if not enabled else "enable")
    if cognito_admin.available():
        _cognito(lambda: cognito_admin.set_enabled(username, enabled))
    else:
        _directory_account(session, username).active = enabled
    _audit(session, str(user["sub"]), "USER_ENABLED" if enabled else "USER_DISABLED", "user", username, {"username": username})


def sign_out(session: Session, user: dict, username: str) -> None:
    require_admin(user)
    _guard_self(user, username, "remotely sign out")
    if not cognito_admin.available():
        raise WorkflowError(409, "Remote sign-out is available with Cognito sign-in only.")
    _cognito(lambda: cognito_admin.sign_out(username))
    _audit(session, str(user["sub"]), "USER_SIGNED_OUT", "user", username, {"username": username})


def invite(session: Session, user: dict, username: str | None, email: str, role: str, name: str | None) -> dict:
    require_admin(user)
    if role not in ROLES:
        raise WorkflowError(422, "Unknown role")
    email = email.strip()
    if not EMAIL.match(email):
        raise WorkflowError(422, "Enter a valid email address")
    username = (username or email).strip()
    if not USERNAME.match(username):
        raise WorkflowError(422, "Usernames may use letters, numbers and . _ @ + - only")
    if not cognito_admin.available():
        raise WorkflowError(409, "Invitations need Cognito sign-in. Use “Add directory user” instead.")
    person = _cognito(lambda: cognito_admin.invite(username, email, role, (name or "").strip() or None))
    _audit(session, str(user["sub"]), "USER_INVITED", "user", username, {"username": username, "role": role})
    return person


# ---------------------------------------------------------------- cases

def cases(session: Session, user: dict) -> list[dict]:
    require_admin(user)
    now = _now()
    rows = session.scalars(
        select(Analysis).options(selectinload(Analysis.owner), selectinload(Analysis.media_files), selectinload(Analysis.findings))
        .order_by(Analysis.created_at.desc()).limit(2000)
    ).all()
    out = []
    for analysis in rows:
        media = analysis.media_files[0] if analysis.media_files else None
        reviewed = sum(1 for finding in analysis.findings if finding.human_disposition is not None)
        out.append({
            "id": analysis.id, "title": analysis.title, "status": analysis.status, "owner": analysis.owner.username,
            "media_kind": media.media_kind if media else "audio", "size_bytes": media.size_bytes if media else 0,
            "created_at": _utc(analysis.created_at), "updated_at": _utc(analysis.updated_at),
            "age_days": (now - _utc(analysis.created_at)).days,
            "finding_count": len(analysis.findings), "reviewed_count": reviewed,
        })
    return out


def reassign(session: Session, user: dict, analysis_id: str, username: str) -> dict:
    require_admin(user)
    username = username.strip()
    if not USERNAME.match(username):
        raise WorkflowError(422, "Enter a valid username")
    analysis = session.scalar(select(Analysis).where(Analysis.id == analysis_id).options(selectinload(Analysis.owner)))
    if analysis is None:
        raise WorkflowError(404, "Case not found")
    previous = analysis.owner.username
    if previous == username:
        raise WorkflowError(409, "That person already owns this case")
    target = session.scalar(select(User).where(User.username == username))
    if target is None:
        if cognito_admin.available():
            known = {person["username"] for person in _cognito(cognito_admin.list_people)}
            if username not in known:
                raise WorkflowError(404, "No user with that username")
        else:
            raise WorkflowError(404, "No user with that username")
        target = User(id=str(uuid4()), username=username, display_name=username, password_hash=None,
                      role_name="investigator", active=True, created_at=_now())
        session.add(target)
        session.flush()
    analysis.owner_id = target.id
    if analysis.legacy_report_id:
        report_store.set_report_owner(settings.report_db_path, analysis.legacy_report_id, username)
    _audit(session, str(user["sub"]), "CASE_REASSIGNED", "analysis", analysis.id,
           {"analysis_id": analysis.id, "from": previous, "to": username})
    session.flush()
    return {"id": analysis.id, "owner": username}


# ---------------------------------------------------------------- detectors

def detectors(session: Session, user: dict) -> list[dict]:
    require_admin(user)
    rows: dict[str, dict] = defaultdict(lambda: {
        "runs": 0, "functional": 0, "unavailable": 0, "errors": 0, "last_run": None, "versions": set(),
        "findings": 0, "reviewed": 0, "agree": 0, "disagree": 0, "uncertain": 0, "needs_expert_review": 0,
    })
    for name, version, modality, status, created_at in session.execute(
        select(ModelRun.model_name, ModelRun.model_version, ModelRun.modality, ModelRun.status, ModelRun.created_at)
    ):
        row = rows[name]
        row["modality"] = modality
        row["runs"] += 1
        row["versions"].add(version)
        if status == "functional":
            row["functional"] += 1
        elif status == "error":
            row["errors"] += 1
        else:
            row["unavailable"] += 1
        stamp = _utc(created_at)
        if stamp and (row["last_run"] is None or stamp > row["last_run"]):
            row["last_run"] = stamp
    for name, disposition, count in session.execute(
        select(Finding.model_name, Finding.human_disposition, func.count()).group_by(Finding.model_name, Finding.human_disposition)
    ):
        row = rows[name]
        row["findings"] += int(count)
        if disposition:
            row["reviewed"] += int(count)
            if disposition in row:
                row[disposition] += int(count)
    out = []
    for name, row in rows.items():
        out.append({**row, "model_name": name, "modality": row.get("modality", "unknown"),
                    "versions": sorted(row["versions"]),
                    "disagreement_rate": (row["disagree"] / row["reviewed"]) if row["reviewed"] else None})
    out.sort(key=lambda item: -item["runs"])
    return out


# ---------------------------------------------------------------- assistant

def assistant_usage(session: Session, user: dict, days: int = 30) -> dict:
    require_admin(user)
    days = max(1, min(days, MAX_PERIOD_DAYS))
    today = _now().date()
    start = today - timedelta(days=days - 1)
    since = datetime(start.year, start.month, start.day, tzinfo=timezone.utc)
    rows = session.execute(
        select(AssistantUsage.user_id, AssistantUsage.created_at, AssistantUsage.input_tokens, AssistantUsage.output_tokens)
        .where(AssistantUsage.created_at >= since)
    ).all()
    daily = {key: {"date": key, "messages": 0, "tokens": 0} for key in _days(start, days)}
    people: dict[str, dict] = defaultdict(lambda: {"messages": 0, "input_tokens": 0, "output_tokens": 0, "last_used": None})
    for user_id, created_at, input_tokens, output_tokens in rows:
        stamp = _utc(created_at)
        total = int(input_tokens or 0) + int(output_tokens or 0)
        bucket = daily.get(stamp.date().isoformat())
        if bucket:
            bucket["messages"] += 1
            bucket["tokens"] += total
        person = people[user_id]
        person["messages"] += 1
        person["input_tokens"] += int(input_tokens or 0)
        person["output_tokens"] += int(output_tokens or 0)
        if person["last_used"] is None or stamp > person["last_used"]:
            person["last_used"] = stamp
    window = {item["user_id"]: item for item in (
        {"user_id": user_id, **usage.status(session, user_id)} for user_id in people)}
    out = [{"username": name, **value, "tokens": value["input_tokens"] + value["output_tokens"],
            "percent_of_cap_24h": window.get(name, {}).get("percent_used", 0),
            "exhausted": window.get(name, {}).get("exhausted", False)} for name, value in people.items()]
    out.sort(key=lambda item: -item["tokens"])
    return {
        "days": days, "provider": settings.assistant_provider, "metered": usage.metered(),
        "per_user_daily_messages": settings.assistant_daily_messages or None,
        "per_user_daily_tokens": settings.assistant_daily_tokens or None,
        "global_daily_tokens": settings.assistant_global_daily_tokens or None,
        "messages_per_minute": settings.assistant_messages_per_minute or None,
        "daily": list(daily.values()), "people": out,
    }


# ---------------------------------------------------------------- audit

def _audit_query(actor: str | None, action: str | None, since: datetime | None, until: datetime | None, query: str | None):
    stmt = select(AuditEvent)
    if actor:
        stmt = stmt.where(AuditEvent.actor_id == actor)
    if action:
        stmt = stmt.where(AuditEvent.action == action)
    if since:
        stmt = stmt.where(AuditEvent.timestamp >= since)
    if until:
        stmt = stmt.where(AuditEvent.timestamp < until)
    if query:
        needle = f"%{query.strip().lower()}%"
        stmt = stmt.where(func.lower(AuditEvent.entity_id).like(needle) | func.lower(AuditEvent.actor_id).like(needle))
    return stmt


def _event(event: AuditEvent, titles: dict[str, str]) -> dict:
    metadata = event.event_metadata or {}
    analysis_id = metadata.get("analysis_id") or (event.entity_id if event.entity_type == "analysis" else None)
    return {
        "id": event.id, "actor_id": event.actor_id, "action": event.action, "entity_type": event.entity_type,
        "entity_id": event.entity_id, "timestamp": _utc(event.timestamp), "metadata": metadata,
        "analysis_id": analysis_id, "analysis_title": titles.get(str(analysis_id)) if analysis_id else None,
    }


def _titles(session: Session, events: list[AuditEvent]) -> dict[str, str]:
    ids = set()
    for event in events:
        metadata = event.event_metadata or {}
        value = metadata.get("analysis_id") or (event.entity_id if event.entity_type == "analysis" else None)
        if value:
            ids.add(str(value))
    if not ids:
        return {}
    return dict(session.execute(select(Analysis.id, Analysis.title).where(Analysis.id.in_(ids))).all())


def audit(session: Session, user: dict, *, actor: str | None = None, action: str | None = None,
          since: datetime | None = None, until: datetime | None = None, query: str | None = None,
          limit: int = 50, offset: int = 0) -> dict:
    require_admin(user)
    stmt = _audit_query(actor, action, since, until, query)
    total = int(session.scalar(select(func.count()).select_from(stmt.subquery())) or 0)
    events = list(session.scalars(stmt.order_by(AuditEvent.timestamp.desc()).offset(offset).limit(limit)))
    titles = _titles(session, events)
    return {
        "total": total, "offset": offset, "limit": limit,
        "events": [_event(event, titles) for event in events],
        "actions": sorted(session.scalars(select(AuditEvent.action).distinct())),
        "actors": sorted(session.scalars(select(AuditEvent.actor_id).distinct())),
    }


def audit_csv(session: Session, user: dict, **filters) -> str:
    require_admin(user)
    stmt = _audit_query(**filters).order_by(AuditEvent.timestamp.desc()).limit(MAX_AUDIT_EXPORT)
    events = list(session.scalars(stmt))
    titles = _titles(session, events)
    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow(["timestamp_utc", "actor", "action", "record_type", "record_id", "case_id", "case_title", "details"])
    for event in events:
        row = _event(event, titles)
        details = "; ".join(f"{key}={value}" for key, value in sorted(row["metadata"].items()) if key != "analysis_id")
        writer.writerow([row["timestamp"].isoformat() if row["timestamp"] else ""] + [_csv_safe(str(value)) for value in (
            row["actor_id"], row["action"], row["entity_type"], row["entity_id"], row["analysis_id"] or "",
            row["analysis_title"] or "", details)])
    return buffer.getvalue()


def _csv_safe(value: str) -> str:
    # Spreadsheet formula injection: a cell starting with = + - @ runs as a formula when opened.
    return f"'{value}" if value[:1] in ("=", "+", "-", "@", "\t", "\r") else value
