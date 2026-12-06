"""Engine lifecycle. Tests and requests read the database URL at call time."""

import threading
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from sqlalchemy import create_engine, delete, event, select, update
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

from deeptrace.config import settings
from deeptrace.db.models import Analysis, Base, Report, Role, User

_engine: Engine | None = None
_engine_url: str | None = None
_session_factory: sessionmaker[Session] | None = None
_ready: set[str] = set()
# FastAPI runs sync handlers in a thread pool, so a page that fires several requests at once would run
# create_all concurrently. Postgres CREATE TABLE is not safe under that race (pg_type unique violation).
_init_lock = threading.Lock()

ROLES = {
    "investigator": "Screens media, reviews findings, and creates reports.",
    "administrator": "Manages users, roles, model configuration, and system settings.",
}
RETIRED_ROLES = ("forensic_reviewer", "supervisor")
# Statuses from the earlier review/approval workflow; such cases reopen as screening.
RETIRED_STATUSES = ("INVESTIGATOR_REVIEW", "EXPERT_REVIEW_REQUESTED", "SUPERVISOR_REVIEW", "CHANGES_REQUESTED")


def reset_engine() -> None:
    global _engine, _engine_url, _session_factory
    if _engine is not None:
        _engine.dispose()
    _engine = None
    _engine_url = None
    _session_factory = None
    _ready.clear()


def get_engine() -> Engine:
    global _engine, _engine_url, _session_factory
    url = settings.database_url
    if _engine is not None and _engine_url != url:
        reset_engine()
    if _engine is None:
        if url.startswith("sqlite:///"):
            path = url.removeprefix("sqlite:///")
            if path and path != ":memory:":
                Path(path).parent.mkdir(parents=True, exist_ok=True)
        connect_args = {"check_same_thread": False} if url.startswith("sqlite") else {}
        # Managed databases (RDS) drop idle connections and fail over; check a pooled connection before use.
        pool_args = {} if url.startswith("sqlite") else {"pool_pre_ping": True, "pool_recycle": 1800}
        _engine = create_engine(url, connect_args=connect_args, future=True, **pool_args)
        _engine_url = url
        _session_factory = sessionmaker(bind=_engine, autoflush=False, expire_on_commit=False, future=True)
    return _engine


@event.listens_for(Engine, "connect")
def _enable_sqlite_foreign_keys(dbapi_connection, _connection_record) -> None:
    if dbapi_connection.__class__.__module__.startswith("sqlite3"):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()


def init_db() -> None:
    engine = get_engine()
    key = str(engine.url)
    if key in _ready:
        return
    with _init_lock:
        if key in _ready:
            return
        Base.metadata.create_all(engine)
        with Session(engine) as session:
            existing = set(session.scalars(select(Role.name)))
            for name, description in ROLES.items():
                if name not in existing:
                    session.add(Role(name=name, description=description))
            session.flush()
            _retire_old_workflow(session)
            session.commit()
        _ready.add(key)


def _retire_old_workflow(session: Session) -> None:
    """Fold data from the retired roles and review statuses into the two-role, screening/report workflow."""
    session.execute(update(User).where(User.role_name.in_(RETIRED_ROLES)).values(role_name="investigator"))
    session.execute(delete(Role).where(Role.name.in_(RETIRED_ROLES)))
    reopened = list(session.scalars(select(Analysis.id).where(Analysis.status.in_(RETIRED_STATUSES))))
    if reopened:
        session.execute(update(Analysis).where(Analysis.id.in_(reopened)).values(status="AI_SCREENING_COMPLETE"))
        session.execute(update(Report).where(Report.analysis_id.in_(reopened)).values(status="draft"))
    for name, description in ROLES.items():
        session.execute(update(Role).where(Role.name == name).values(description=description))


@contextmanager
def session_scope() -> Iterator[Session]:
    init_db()
    if _session_factory is None:
        raise RuntimeError("Database session factory is not initialized")
    session = _session_factory()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


def get_session() -> Iterator[Session]:
    with session_scope() as session:
        yield session
