"""Background jobs for requests that outlast a proxy timeout (CloudFront waits at most 60-180 s).

The client submits work, gets a job id at once, and polls ``GET /v1/jobs/{id}``. Jobs live in this
process's memory: the API runs as a single uvicorn process, and a restart loses unfinished jobs (the
poll then returns 404 and the client asks the user to try again). Finished jobs are kept for
``RETENTION_SECONDS`` so a slow poller still sees the result.

A job can carry ``on_unclaimed``: if nobody polls the finished result within ``CLAIM_GRACE_SECONDS`` (the
user closed the tab), it is called once, so the owner can be told by email that the work is done.
"""

import logging
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from time import monotonic
from typing import Any, Callable

from fastapi import HTTPException

logger = logging.getLogger("deeptrace.jobs")

RETENTION_SECONDS = 3600
# Detector concurrency is limited inside each job (DEEPTRACE_MAX_PARALLEL_RUNNERS); this only caps how
# many uploads are processed at once. Further submissions wait as "queued".
MAX_CONCURRENT_JOBS = 4
# A page polls every few seconds; a finished job nobody fetched within this window was left behind.
CLAIM_GRACE_SECONDS = 30.0


@dataclass
class Job:
    id: str
    owner: str
    kind: str
    status: str = "queued"  # queued | running | done | error
    result: Any = None
    status_code: int | None = None
    detail: str | None = None
    finished_at: float | None = field(default=None, repr=False)
    # Set when a poll has seen the finished result.
    claimed: bool = field(default=False, repr=False)

    def public(self) -> dict[str, Any]:
        return {"job_id": self.id, "kind": self.kind, "status": self.status, "result": self.result,
                "status_code": self.status_code, "detail": self.detail}


_jobs: dict[str, Job] = {}
_lock = threading.Lock()
_pool = ThreadPoolExecutor(max_workers=MAX_CONCURRENT_JOBS, thread_name_prefix="deeptrace-job")


def _prune(now: float) -> None:
    expired = [key for key, job in _jobs.items() if job.finished_at is not None and now - job.finished_at > RETENTION_SECONDS]
    for key in expired:
        del _jobs[key]


def submit(owner: str, kind: str, work: Callable[[], Any], failure_detail: str,
           cleanup: Callable[[], None] | None = None,
           on_unclaimed: Callable[[Job], None] | None = None) -> Job:
    """Run ``work`` in the background. Its return value must be JSON-ready.

    An ``HTTPException`` from ``work`` becomes the job's error status and detail, exactly as the
    synchronous endpoint would have answered; any other exception is logged and reported with
    ``failure_detail``. ``cleanup`` always runs after ``work``.
    """
    job = Job(id=uuid.uuid4().hex, owner=owner, kind=kind)
    with _lock:
        _prune(monotonic())
        _jobs[job.id] = job

    def run() -> None:
        job.status = "running"
        try:
            job.result = work()
            job.status_code = 200
            job.status = "done"
        except HTTPException as exc:
            job.status_code = exc.status_code
            job.detail = exc.detail if isinstance(exc.detail, str) else failure_detail
            job.status = "error"
        except Exception:  # noqa: BLE001 - reported to the poller, not raised into the pool
            logger.exception("job_failed kind=%s id=%s", kind, job.id)
            job.status_code = 500
            job.detail = failure_detail
            job.status = "error"
        finally:
            job.finished_at = monotonic()
            if cleanup:
                try:
                    cleanup()
                except Exception:  # noqa: BLE001
                    logger.exception("job_cleanup_failed kind=%s id=%s", kind, job.id)
            if on_unclaimed:
                timer = threading.Timer(CLAIM_GRACE_SECONDS, _check_claimed, (job, on_unclaimed))
                timer.daemon = True
                timer.start()

    _pool.submit(run)
    return job


def _check_claimed(job: Job, on_unclaimed: Callable[[Job], None]) -> None:
    if job.claimed:
        return
    try:
        on_unclaimed(job)
    except Exception:  # noqa: BLE001 - a notice must never break the job runner
        logger.exception("job_unclaimed_handler_failed kind=%s id=%s", job.kind, job.id)


def get(job_id: str, owner: str) -> Job | None:
    """The job, or None if it does not exist, has expired, or belongs to someone else.

    Returning a finished job to its owner marks it claimed, so no "ready" email follows.
    """
    with _lock:
        job = _jobs.get(job_id)
    if job is None or job.owner != owner:
        return None
    if job.status in ("done", "error"):
        job.claimed = True
    return job


def clear() -> None:
    """Tests only."""
    with _lock:
        _jobs.clear()
