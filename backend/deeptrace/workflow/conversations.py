"""Assistant conversations saved per user, so the sidebar shows the same conversations in every browser.

A conversation is private to the user who wrote it and needs read access to its case; it is deleted with the
case. The client owns the conversation ID and sends the whole conversation on each save (a few KB at most).
"""
from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from deeptrace.db.models import Analysis, AssistantConversation
from deeptrace.workflow.access import WorkflowError

MAX_CONVERSATIONS = 30


def _owner(user: dict) -> str:
    return str(user["sub"])


def _out(row: AssistantConversation, analysis: Analysis) -> dict:
    return {
        "id": row.id, "case_id": row.analysis_id, "case_title": analysis.title, "title": row.title,
        "messages": row.messages or [], "draft": row.draft or "", "updated_at": row.updated_at,
    }


def list_conversations(session: Session, user: dict) -> list[dict]:
    from deeptrace.workflow.service import _require
    rows = session.scalars(select(AssistantConversation).where(AssistantConversation.owner == _owner(user))
                           .order_by(AssistantConversation.updated_at.desc()).limit(MAX_CONVERSATIONS))
    result = []
    for row in rows:
        try:
            analysis = _require(session, user, row.analysis_id)
        except WorkflowError:
            continue  # access to the case was removed; keep the row but do not show it
        result.append(_out(row, analysis))
    return result


def save_conversation(session: Session, user: dict, conversation_id: str, body: dict) -> dict:
    from deeptrace.workflow.service import _require
    analysis = _require(session, user, body["case_id"])
    row = session.get(AssistantConversation, conversation_id)
    if row is not None and row.owner != _owner(user):
        raise WorkflowError(404, "Conversation not found")
    # An answer still streaming when the page saved cannot resume elsewhere.
    messages = [{**message, "status": "stopped"} if message.get("status") == "streaming" else message
                for message in body["messages"]]
    now = datetime.now(timezone.utc)
    if row is None:
        row = AssistantConversation(id=conversation_id, owner=_owner(user), analysis_id=analysis.id, created_at=now)
        session.add(row)
    elif row.analysis_id != analysis.id:
        raise WorkflowError(409, "A conversation stays with its case")
    row.title, row.messages, row.draft, row.updated_at = body["title"], messages, body.get("draft") or "", now
    session.flush()
    _trim(session, user)
    return _out(row, analysis)


def delete_conversation(session: Session, user: dict, conversation_id: str) -> None:
    row = session.get(AssistantConversation, conversation_id)
    if row is None or row.owner != _owner(user):
        raise WorkflowError(404, "Conversation not found")
    session.delete(row)


def delete_for_analysis(session: Session, analysis_id: str) -> None:
    session.execute(delete(AssistantConversation).where(AssistantConversation.analysis_id == analysis_id))


def _trim(session: Session, user: dict) -> None:
    """Keep each user's most recent conversations only."""
    stale = session.scalars(select(AssistantConversation.id).where(AssistantConversation.owner == _owner(user))
                            .order_by(AssistantConversation.updated_at.desc()).offset(MAX_CONVERSATIONS)).all()
    if stale:
        session.execute(delete(AssistantConversation).where(AssistantConversation.id.in_(stale)))
