"""Case facts the assistant needs to answer like an investigator's colleague, built from stored records only.

The assistant used to see only findings above threshold and a report excerpt. It could not say what a detector
checks ("is LFCC-LCNN the vocoder check?"), where the investigator is in the player ("this frame"), or whether
the file has audio. These helpers add those facts; scores stay exactly as recorded.
"""
from __future__ import annotations

from typing import Any

# What each detector looks at, in plain words. Matched on the stored model name (case-insensitive).
DETECTOR_GUIDE: list[tuple[str, str]] = [
    ("efficientnet", "Face manipulation: face swaps or face reenactment, scored on aligned face crops from sampled "
                     "frames. It does not look at the background, the whole scene or the audio."),
    ("effort", "Face manipulation (research alternative to EfficientNet-B4), on aligned face crops."),
    ("community forensics", "AI-generated imagery: whether whole frames look made by an image or video generator. "
                            "It does not check faces specifically and does not use the audio."),
    ("cnndetection", "GAN artifacts: upsampling traces left by older GAN image generators, on whole frames."),
    ("lfcc-lcnn", "Vocoder and spectral artifacts: traces neural vocoders leave when they synthesize speech, read "
                  "from linear-frequency cepstral features of the audio. This is the vocoder-artifact detector."),
    ("aasist", "Synthetic or spoofed speech (text-to-speech or voice conversion), read from the raw audio waveform."),
    ("nes2net", "Synthetic speech (research alternative to AASIST)."),
    ("softnet", "Micro-expression intervals: a supplementary measurement, not a manipulation detector."),
    ("mock", "Demonstration detector: its scores are placeholders, not real results."),
]


def detector_purpose(model_name: str) -> str:
    name = model_name.lower()
    for key, purpose in DETECTOR_GUIDE:
        if key in name:
            return purpose
    return "Purpose not recorded for this detector."


def _sample_values(samples: Any) -> list[float]:
    values = []
    for sample in samples or []:
        value = sample.get("raw_score", sample.get("score")) if isinstance(sample, dict) else sample
        if isinstance(value, (int, float)):
            values.append(float(value))
    return values


def detector_summary(run: Any) -> dict:
    """One detector's purpose and recorded result, from a stored model run."""
    values = _sample_values(run.sample_scores)
    threshold = run.threshold
    return {
        "name": run.model_name,
        "modality": run.modality,
        "checks": detector_purpose(run.model_name),
        "status": run.status,
        "model_score": run.raw_score,
        "threshold": threshold,
        "rule_met": run.raw_score is not None and threshold is not None and run.raw_score >= threshold,
        "samples": len(values),
        "samples_at_or_above_threshold": sum(value >= threshold for value in values) if threshold is not None else None,
    }


def media_facts(media: Any, runs: list[Any]) -> dict | None:
    if media is None:
        return None
    audio_ran = any(run.modality == "audio" and run.status == "functional" for run in runs)
    return {
        "kind": media.media_kind,
        "duration_seconds": media.duration_seconds,
        # An audio detector that ran successfully proves there was an audio track to analyze.
        "has_audio_track": media.media_kind == "audio" or audio_ran,
    }


NEAR_SECONDS = 2.0  # a timed forensic notice this close to the player position counts as "at this frame"
FORENSIC_NOTE_LIMIT = 20


def _field(item: Any, key: str, default: Any = None) -> Any:
    return item.get(key, default) if isinstance(item, dict) else getattr(item, key, default)


def forensic_lines(checks: Any, position: Any = None) -> list[str]:
    """The stored non-AI forensic checks (audio continuity, structure, provenance...) with their timed notices."""
    if not checks:
        return []
    lines = ["Forensic checks (model-free measurements of the file; leads for review, not detector findings, never "
             "combined with detector scores):"]
    near: list[str] = []
    for check in checks:
        title, status = _field(check, "title") or _field(check, "check_id"), _field(check, "status")
        notes = _field(check, "findings") or []
        line = f"- {title}: {status}"
        if notes:
            shown = [str(_field(note, "text")) for note in notes[:FORENSIC_NOTE_LIMIT]]
            line += ". " + " ".join(shown)
        elif status == "measured":
            line += ", nothing noted"
        limits = _field(check, "limitations") or []
        if limits:
            line += f". Limitation: {limits[0]}"
        lines.append(line)
        if isinstance(position, (int, float)):
            for note in notes:
                at = _field(note, "time_seconds")
                if isinstance(at, (int, float)) and abs(at - position) <= NEAR_SECONDS:
                    near.append(f"{title} at {at:.1f} s: {_field(note, 'text')}")
    if isinstance(position, (int, float)):
        lines.append(f"Forensic notices within {NEAR_SECONDS:.0f} s of the player position: "
                     + ("; ".join(near) if near else "none") + ".")
    return lines


def context_lines(context: dict) -> list[str]:
    """Prompt lines for the media facts, every detector's purpose and result, and the player position."""
    lines: list[str] = []
    media = context.get("media")
    if media:
        duration = media.get("duration_seconds")
        length = f", {duration:.1f} s long" if isinstance(duration, (int, float)) else ""
        audio = ("It has an audio track, and the audio detectors below analyzed it."
                 if media.get("has_audio_track") else "No audio was analyzed for this file.")
        lines.append(f"Recording: {media.get('kind')}{length}. {audio}")
        if media.get("has_audio_track") and media.get("kind") == "video":
            lines.append("The separate video-description model cannot hear. When its notes say audio is unavailable, "
                         "that describes its own limits, not the file.")
    detectors = context.get("detectors") or []
    if detectors:
        lines.append("Detectors that ran on this case (each scored on its own; scores are never combined):")
        for item in detectors:
            if item.get("status") != "functional" or item.get("model_score") is None:
                result = f"did not return a result ({item.get('status')})"
            else:
                counted = item.get("samples_at_or_above_threshold")
                samples = f"; {counted} of {item['samples']} samples at or above it" if item.get("samples") else ""
                result = (f"model score {item['model_score']:.3f}, threshold {item['threshold']}{samples}; "
                          + ("rule met, flagged for review" if item.get("rule_met") else "rule not met, not flagged"))
            lines.append(f"- {item['name']} ({item['modality']}). Checks: {item['checks']} Result: {result}.")
    position = context.get("media_time")
    lines.extend(forensic_lines(context.get("forensics"), position))
    if isinstance(position, (int, float)):
        lines.append(f"The investigator's player is at {position:.2f} s. Treat \"this frame\", \"here\", \"now\" and "
                     "\"where I am\" as that moment, and say which time you mean in your answer. If you can inspect the "
                     "video, look at a short range around it.")
    return lines
