"""Targeted screening: which questions the investigator asked, and which detectors answer them.

A screening question is a ``ComponentResult.task`` value. The request names a tab (``audio``,
``video`` or ``image``) and the questions to screen for; only the detectors for those questions run. A request
that names neither gets the behaviour that predates targeted screening (every applicable question,
the historical detector set). Validation lives here so the route stays thin; every failure is a 422.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

TASKS: tuple[str, ...] = ("face_manipulation", "synthetic_video", "audio_spoof")
# A still image answers the two frame questions; it has no voice and no motion.
TASKS_BY_KIND: dict[str, tuple[str, ...]] = {"audio": ("audio_spoof",), "video": TASKS,
    "image": ("face_manipulation", "synthetic_video")}
TAB_TASKS: dict[str, tuple[str, ...]] = TASKS_BY_KIND
TABS = tuple(TAB_TASKS)

# Investigator-facing wording, used in "Not screened" limitations.
TASK_QUESTIONS = {
    "audio_spoof": "Is the voice synthetic or cloned?",
    "face_manipulation": "Was a real person's face swapped or edited?",
    "synthetic_video": "Is the scene synthetic?",
}
TASK_SUBJECTS = {
    "audio_spoof": "synthetic or cloned voice",
    "face_manipulation": "face swap or face edit",
    "synthetic_video": "Synthetic scene",
}

# Supplementary review checks (analyzers/review_signals.py and micro-expression spotting) and the
# question each one informs. "compression" does not belong to one question: it runs whenever any
# video question is selected. Documented in docs/models/registry.md.
ANY_VIDEO_TASK = "any_video_task"
REVIEW_CHECK_TASKS = {
    "gan_frequency": "synthetic_video",
    "blink": "face_manipulation",
    "facial_motion": "face_manipulation",
    "micro_expression": "face_manipulation",
    "compression": ANY_VIDEO_TASK,
    "mel_spectrogram": "audio_spoof",
    "vocoder": "audio_spoof",
    "background_noise": "audio_spoof",
}


# Individually selectable detectors and the question each one answers. A request may name detectors
# instead of questions; the questions then follow from the detectors chosen.
DETECTOR_TASKS: dict[str, str] = {
    "face": "face_manipulation",
    "micro_expression": "face_manipulation",
    "scene": "synthetic_video",
    "gan_artifacts": "synthetic_video",
    "speech": "audio_spoof",
    "vocoder_artifacts": "audio_spoof",
}
# Detectors that cannot run on a media kind even though their question applies to it.
# Micro-expression spotting needs motion between frames, which a still image does not have.
DETECTORS_NOT_FOR_KIND: dict[str, frozenset[str]] = {"image": frozenset({"micro_expression"})}
# Voice detector ids as used by settings.voice_detectors().
VOICE_IDS = {"speech": "aasist", "vocoder_artifacts": "vocoder_artifacts"}


class ScreeningRequestError(ValueError):
    """The request's tab or questions are invalid; reported as HTTP 422."""


@dataclass(frozen=True)
class ScreeningRequest:
    media_tab: Literal["audio", "video", "image"] | None
    tasks: tuple[str, ...] | None  # None: the tab's (or the media kind's) default questions
    detectors: tuple[str, ...] | None = None  # None: every detector of the selected questions

    @property
    def legacy(self) -> bool:
        return self.media_tab is None and self.tasks is None and self.detectors is None


@dataclass(frozen=True)
class ScreeningPlan:
    media_tab: Literal["audio", "video", "image"] | None
    tasks: tuple[str, ...]  # requested questions, in canonical order
    not_screened: tuple[str, ...]
    legacy: bool
    voice_tab: Literal["audio", "video", "image"] | None  # whose voice-detector setting applies; None for legacy
    detectors: tuple[str, ...] | None = None  # explicitly chosen detectors; None: question defaults

    def wants(self, task: str) -> bool:
        return task in self.tasks

    def runs(self, detector: str, by_default: bool) -> bool:
        """Whether a detector runs: as chosen when detectors were named, otherwise by question."""
        return detector in self.detectors if self.detectors is not None else by_default

    def keeps_review_check(self, technique: str) -> bool:
        if self.legacy:
            return True
        task = REVIEW_CHECK_TASKS.get(technique)
        if task == ANY_VIDEO_TASK:
            return any(item in self.tasks for item in ("face_manipulation", "synthetic_video"))
        return task in self.tasks


def parse_request(media_tab: str | None, tasks: list[str] | None, detectors: list[str] | None = None) -> ScreeningRequest:
    """Validate the form fields that do not depend on the uploaded media."""
    if media_tab is not None and media_tab not in TABS:
        raise ScreeningRequestError(f"Unknown media_tab '{media_tab}'. Use one of: {', '.join(TABS)}.")
    chosen = None
    if detectors is not None:
        chosen = tuple(dict.fromkeys(item.strip() for item in detectors if item.strip()))
        if not chosen:
            raise ScreeningRequestError("Select at least one model.")
        unknown = [item for item in chosen if item not in DETECTOR_TASKS]
        if unknown:
            raise ScreeningRequestError(f"Unknown model: {', '.join(unknown)}. Use one or more of: {', '.join(DETECTOR_TASKS)}.")
        derived = tuple(dict.fromkeys(DETECTOR_TASKS[item] for item in chosen))
        if tasks is not None and set(item.strip() for item in tasks if item.strip()) != set(derived):
            raise ScreeningRequestError("The selected questions do not match the selected models.")
        tasks = list(derived)
    selected = None
    if tasks is not None:
        selected = tuple(dict.fromkeys(item.strip() for item in tasks if item.strip()))
        if not selected:
            raise ScreeningRequestError("Select at least one screening question.")
        unknown = [item for item in selected if item not in TASKS]
        if unknown:
            raise ScreeningRequestError(f"Unknown screening question: {', '.join(unknown)}. "
                f"Use one or more of: {', '.join(TASKS)}.")
    return ScreeningRequest(media_tab=media_tab, tasks=selected, detectors=chosen)  # type: ignore[arg-type]


def plan(request: ScreeningRequest, media_kind: str) -> ScreeningPlan:
    """Resolve the request against the detected media kind."""
    applicable = TASKS_BY_KIND[media_kind]
    if request.legacy and media_kind != "image":
        return ScreeningPlan(media_tab=None, tasks=applicable, not_screened=(), legacy=True, voice_tab=None)
    if request.media_tab is not None and request.media_tab != media_kind:
        raise ScreeningRequestError(f"The {request.media_tab} tab was used, but the uploaded file is {media_kind}. "
            f"Upload it from the {media_kind.capitalize()} tab.")
    tab = request.media_tab or media_kind
    selected = request.tasks if request.tasks is not None else TAB_TASKS[tab]
    mismatched = [item for item in selected if item not in applicable]
    if mismatched:
        raise ScreeningRequestError(f"{', '.join(mismatched)} does not apply to {media_kind} files.")
    excluded = [item for item in (request.detectors or ()) if item in DETECTORS_NOT_FOR_KIND.get(media_kind, ())]
    if excluded:
        raise ScreeningRequestError(f"{', '.join(excluded)} does not apply to {media_kind} files.")
    ordered = tuple(item for item in TASKS if item in selected)
    return ScreeningPlan(media_tab=request.media_tab, tasks=ordered,  # type: ignore[arg-type]
        not_screened=tuple(item for item in applicable if item not in ordered), legacy=False,
        voice_tab=tab, detectors=request.detectors)  # type: ignore[arg-type]


# ComponentResult.detector_id values (every adapter that can answer a selectable detector) -> detector.
COMPONENT_DETECTORS: dict[str, str] = {
    "deepfakebench_efficientnet_b4": "face", "face_detector": "face",
    "community_forensics": "scene",
    "cnn_gan_artifacts": "gan_artifacts",
    "aasist": "speech", "audio_spoof_detector": "speech",
    "lfcc_lcnn_artifacts": "vocoder_artifacts",
}
# Detectors reported as review checks rather than components, by ReviewCheck.technique.
REVIEW_CHECK_DETECTORS: dict[str, str] = {"micro_expression": "micro_expression"}


def detectors_for_kind(media_kind: str) -> tuple[str, ...]:
    """Selectable detectors that can run on this media kind, in DETECTOR_TASKS order."""
    excluded = DETECTORS_NOT_FOR_KIND.get(media_kind, frozenset())
    return tuple(item for item, task in DETECTOR_TASKS.items()
        if task in TASKS_BY_KIND[media_kind] and item not in excluded)


# Placeholder results (preparation failed, no audio stream) carry a task but no detector id; only the
# primary detector of a question produces those.
TASK_PRIMARY_DETECTOR = {"face_manipulation": "face", "synthetic_video": "scene", "audio_spoof": "speech"}


def detectors_run(runs: list[tuple[str | None, str | None]], review_techniques: list[str]) -> set[str] | None:
    """Selectable detectors a case already ran, from (detector_id, task) per run.

    None when a run records neither (it predates detector ids), so what ran is unknown.
    """
    ran: set[str] = set()
    for detector_id, task in runs:
        if detector_id is None and task is None:
            return None
        detector = COMPONENT_DETECTORS.get(detector_id or "") or (TASK_PRIMARY_DETECTOR.get(task or "") if detector_id is None else None)
        if detector:
            ran.add(detector)
    ran.update(REVIEW_CHECK_DETECTORS[item] for item in review_techniques if item in REVIEW_CHECK_DETECTORS)
    return ran


def merge_scope(previous: dict | None, added: dict, media_kind: str) -> dict:
    """Screening scope of a case after more detectors were run on it."""
    previous = previous or {"media_tab": None, "tasks_requested": list(TASKS_BY_KIND[media_kind]),
        "tasks_not_screened": [], "detectors_by_task": {}}
    requested = set(previous.get("tasks_requested") or []) | set(added.get("tasks_requested") or [])
    by_task = {task: list(items) for task, items in (previous.get("detectors_by_task") or {}).items()}
    for task, items in (added.get("detectors_by_task") or {}).items():
        by_task.setdefault(task, []).extend(item for item in items if item not in by_task[task])
    return {
        "media_tab": previous.get("media_tab") or added.get("media_tab"),
        "tasks_requested": [task for task in TASKS if task in requested],
        "tasks_not_screened": [task for task in TASKS_BY_KIND[media_kind] if task not in requested],
        "detectors_by_task": {task: by_task[task] for task in TASKS if task in by_task},
    }
