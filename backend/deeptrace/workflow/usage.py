"""Assistant usage caps: per-user messages and tokens over a rolling 24 hours, plus a per-minute burst limit.

Caps apply only to paid providers (gemini, bedrock). A question counts once it has used model tokens, so a
model outage that falls back to the rules assistant costs the user nothing. The check runs before the model
is called and the record is written after, so two questions sent at the same moment can both pass; the cap
is a budget, not a hard transactional limit.
"""

from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import uuid4

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from deeptrace.config import settings
from deeptrace.db.models import AssistantUsage
from deeptrace.workflow.access import WorkflowError

WINDOW = timedelta(hours=24)
BURST_WINDOW = timedelta(minutes=1)


def metered() -> bool:
    return settings.assistant_provider != "rules"


class Meter:
    """Adds up model tokens across every call one question makes."""

    def __init__(self) -> None:
        self.input_tokens = 0
        self.output_tokens = 0

    @property
    def used(self) -> bool:
        return self.input_tokens + self.output_tokens > 0

    def add(self, input_tokens: Any, output_tokens: Any) -> None:
        self.input_tokens += max(0, int(input_tokens or 0))
        self.output_tokens += max(0, int(output_tokens or 0))

    def wrap(self, client: Any) -> "MeteredClient":
        return MeteredClient(client, self)


class MeteredClient:
    """A Bedrock runtime client whose `converse` responses add their `usage` to a meter."""

    def __init__(self, client: Any, meter: Meter):
        self.client = client
        self.meter = meter

    def converse(self, **kwargs: Any) -> dict:
        response = self.client.converse(**kwargs)
        usage = response.get("usage") or {}
        self.meter.add(usage.get("inputTokens"), usage.get("outputTokens"))
        return response


def _utc(value: datetime) -> datetime:
    # SQLite returns naive datetimes; every stored value is UTC.
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def status(session: Session, user_id: str, now: datetime | None = None) -> dict:
    """What the user has used in the window, and when enough of it expires to ask again."""
    if not metered():
        return {"limited": False, "exhausted": False, "percent_used": 0, "messages_used": 0, "messages_limit": None,
                "tokens_used": 0, "tokens_limit": None, "resets_at": None}
    now = now or datetime.now(timezone.utc)
    rows = session.execute(
        select(AssistantUsage.created_at, AssistantUsage.input_tokens + AssistantUsage.output_tokens)
        .where(AssistantUsage.user_id == user_id, AssistantUsage.created_at >= now - WINDOW)
        .order_by(AssistantUsage.created_at)
    ).all()
    messages, tokens = len(rows), sum(int(row[1] or 0) for row in rows)
    message_cap, token_cap = settings.assistant_daily_messages, settings.assistant_daily_tokens
    over_messages = bool(message_cap) and messages >= message_cap
    over_tokens = bool(token_cap) and tokens >= token_cap
    fractions = [messages / message_cap if message_cap else 0, tokens / token_cap if token_cap else 0]

    # The window rolls: capacity returns as the oldest questions age out. Find the first moment both caps allow one more.
    frees_at: datetime | None = None
    if over_messages or over_tokens:
        dropped_messages, dropped_tokens = 0, 0
        for created_at, used in rows:
            dropped_messages += 1
            dropped_tokens += int(used or 0)
            frees_at = _utc(created_at) + WINDOW
            if (not message_cap or messages - dropped_messages < message_cap) and (not token_cap or tokens - dropped_tokens < token_cap):
                break
    return {
        "limited": bool(message_cap or token_cap),
        "exhausted": over_messages or over_tokens,
        "percent_used": min(100, round(max(fractions) * 100)),
        "messages_used": messages,
        "messages_limit": message_cap or None,
        "tokens_used": tokens,
        "tokens_limit": token_cap or None,
        "resets_at": frees_at.isoformat() if frees_at else None,
    }


def check(session: Session, user_id: str, now: datetime | None = None) -> None:
    """Raises 429 when the next question would go over a cap."""
    if not metered():
        return
    now = now or datetime.now(timezone.utc)
    if settings.assistant_global_daily_tokens:
        total = session.scalar(
            select(func.coalesce(func.sum(AssistantUsage.input_tokens + AssistantUsage.output_tokens), 0))
            .where(AssistantUsage.created_at >= now - WINDOW)
        )
        if int(total or 0) >= settings.assistant_global_daily_tokens:
            raise WorkflowError(429, "The assistant has reached this deployment's daily usage limit. Try again later.")
    if status(session, user_id, now)["exhausted"]:
        raise WorkflowError(429, "You have reached your assistant limit for the last 24 hours.")
    if settings.assistant_messages_per_minute:
        recent = session.scalar(
            select(func.count()).select_from(AssistantUsage)
            .where(AssistantUsage.user_id == user_id, AssistantUsage.created_at >= now - BURST_WINDOW)
        )
        if int(recent or 0) >= settings.assistant_messages_per_minute:
            raise WorkflowError(429, "Too many questions in the last minute. Wait a moment, then ask again.")


def record(session: Session, user_id: str, analysis_id: str, provider: str, meter: Meter) -> None:
    if not meter.used:
        return
    session.add(AssistantUsage(
        id=str(uuid4()), user_id=user_id, analysis_id=analysis_id, provider=provider,
        input_tokens=meter.input_tokens, output_tokens=meter.output_tokens, created_at=datetime.now(timezone.utc),
    ))
    session.flush()
