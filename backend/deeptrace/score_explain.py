"""On-demand score explanations for one stored detector run.

Occlusion is model-agnostic: the same detector that produced the run scores masked copies of the
media, and each mask's effect is the change in that detector's own score. A frame is split into a
grid and each cell is painted mid-gray; audio is split into spans and each span is silenced.
EfficientNet-B4 also returns its Grad-CAM map, which the runner already supports.

Nothing is stored: like the spectrogram, the result is regenerated from the retained media on request.
"""

from __future__ import annotations

import base64
import json
import math
import subprocess
import tempfile
import wave
from pathlib import Path

from deeptrace.analyzers.artifacts import GANArtifactAnalyzer, VocoderArtifactAnalyzer
from deeptrace.analyzers.audio import AASISTAudioAnalyzer, AudioCommandAnalyzer, Nes2NetAudioAnalyzer
from deeptrace.analyzers.runner import run_command
from deeptrace.analyzers.video import (
    EfficientNetVideoAnalyzer, EffortVideoAnalyzer, SceneVideoAnalyzer, VideoCommandAnalyzer,
)
from deeptrace.config import settings
from deeptrace.ml.attribution import ATTRIBUTION_CAVEAT

GRID = 4
MAX_AUDIO_SPANS = 8
MIN_AUDIO_SPAN_SECONDS = 0.25
RUNNER_TIMEOUT = 900

VIDEO_LIMITATIONS = [
    "Each cell shows how much this model's score changed when that part of the frame was painted mid-gray.",
    "A positive change means the region raised the score: masking it lowered the score.",
    "A gray patch is unlike real image content, so the masked frame can be out of distribution for the model.",
    "The grid is coarse (4 by 4). It locates influence, not manipulation, and it is not proof of either.",
]
FACE_LIMITATIONS = [
    "Face models score only an aligned face crop. A blank cell means no face could be aligned with that region masked.",
]
CROP_LIMITATIONS = [
    "This model resizes and center-crops the frame, so cells at the frame edges may be outside its input.",
]
AUDIO_LIMITATIONS = [
    "Each span shows how much this model's score changed when that span was replaced with silence.",
    "A positive change means the span raised the score: silencing it lowered the score.",
    "Silence is out of distribution for speech models; the change partly reflects the mask itself.",
    "A score change is not evidence that the span was synthesized.",
]


class ExplainError(Exception):
    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code, self.detail = status_code, detail


def _analyzers(explain: bool = False) -> list:
    interval = settings.frame_interval_seconds
    return [
        EfficientNetVideoAnalyzer(settings.efficientnet_command, interval, explain=explain,
            decision_rule=settings.efficientnet_decision_rule),
        EffortVideoAnalyzer(settings.effort_command, interval),
        SceneVideoAnalyzer(settings.scene_command, interval),
        GANArtifactAnalyzer(settings.gan_artifact_command, interval),
        AASISTAudioAnalyzer(settings.aasist_command, "aasist", settings.aasist_window_mode),
        AASISTAudioAnalyzer(settings.aasist_command, "aasist-l", settings.aasist_window_mode),
        Nes2NetAudioAnalyzer(settings.nes2net_command),
        VocoderArtifactAnalyzer(settings.vocoder_artifact_command),
    ]


def analyzer_for(model_name: str, explain: bool = False):
    """The configured analyzer that produced runs under this model name, or None."""
    return next((item for item in _analyzers(explain) if item.model_name == model_name), None)


def explain_run(*, media: Path, media_kind: str, model_name: str, modality: str, threshold: float | None,
                samples: list[dict], time_seconds: float | None, development_mock: bool = False) -> dict:
    if development_mock:
        raise ExplainError(409, "This run holds demonstration values, so there is no model to explain.")
    analyzer = analyzer_for(model_name)
    if analyzer is None:
        raise ExplainError(409, f"{model_name} cannot be re-run here, so its score cannot be explained.")
    if not analyzer.command:
        raise ExplainError(503, f"{model_name} is not configured on this server ({analyzer.command_setting}).")
    with tempfile.TemporaryDirectory(prefix="deeptrace-explain-") as work:
        work_dir = Path(work)
        if isinstance(analyzer, VideoCommandAnalyzer):
            if media_kind not in {"video", "image"}:
                raise ExplainError(409, "This detector scores frames, but the recording has no frames.")
            time = _frame_time(time_seconds, samples, media_kind)
            result = _explain_frame(analyzer, media, media_kind, time, work_dir)
        elif isinstance(analyzer, AudioCommandAnalyzer):
            if media_kind not in {"video", "audio"}:
                raise ExplainError(409, "This detector scores audio, but the recording has no audio.")
            result = _explain_audio(analyzer, media, samples, work_dir)
        else:  # pragma: no cover - every listed analyzer is one of the two
            raise ExplainError(409, f"{model_name} has no explanation method.")
    return {"model_name": model_name, "modality": modality, "threshold": threshold, "method": "occlusion",
            "caveat": ATTRIBUTION_CAVEAT, **result}


def _frame_time(requested: float | None, samples: list[dict], media_kind: str) -> float:
    if media_kind == "image":
        return 0.0
    if requested is not None:
        if not math.isfinite(requested) or requested < 0:
            raise ExplainError(422, "time_seconds must be a non-negative number")
        return requested
    scored = [item for item in samples if isinstance(item.get("raw_score"), (int, float))]
    if not scored:
        return 0.0
    return float(max(scored, key=lambda item: item["raw_score"])["start_time"])


def _ffmpeg(args: list[str]) -> None:
    subprocess.run([settings.ffmpeg_path, "-nostdin", "-v", "error", "-y", *args],
                   capture_output=True, text=True, timeout=max(settings.forensics_timeout_seconds, 60), check=True)


def _cell(row: int, col: int) -> str:
    return f"x=iw*{col}/{GRID}:y=ih*{row}/{GRID}:w=iw/{GRID}+1:h=ih/{GRID}+1:color=0x808080@1:t=fill"


def _explain_frame(analyzer: VideoCommandAnalyzer, media: Path, media_kind: str, time: float, work: Path) -> dict:
    source = work / "source.png"
    try:
        # Lossless grab, then every variant (baseline included) goes through the same JPEG encode.
        _ffmpeg((["-i", str(media)] if media_kind == "image" else ["-ss", f"{time:.3f}", "-i", str(media)])
                + ["-frames:v", "1", str(source)])
        frames = work / "frames"
        frames.mkdir()
        _ffmpeg(["-i", str(source), "-q:v", "2", str(frames / "frame_00001.jpg")])
        cells = [(row, col) for row in range(GRID) for col in range(GRID)]
        for index, (row, col) in enumerate(cells, start=2):
            _ffmpeg(["-i", str(source), "-vf", f"drawbox={_cell(row, col)}", "-q:v", "2",
                     str(frames / f"frame_{index:05d}.jpg")])
    except (OSError, subprocess.SubprocessError) as exc:
        raise ExplainError(503, "The frame could not be extracted from this media.") from exc
    scores = _frame_scores(analyzer, frames)
    baseline = scores.get("frame_00001.jpg")
    if baseline is None:
        raise ExplainError(422, "The model did not score this frame (for a face model: no face could be aligned)."
                           " Choose a frame the model scored.")
    deltas = [[None] * GRID for _ in range(GRID)]
    for index, (row, col) in enumerate(cells, start=2):
        masked = scores.get(f"frame_{index:05d}.jpg")
        deltas[row][col] = None if masked is None else round(baseline - masked, 6)
    limitations = list(VIDEO_LIMITATIONS)
    limitations += FACE_LIMITATIONS if analyzer.scores_faces else CROP_LIMITATIONS if isinstance(analyzer, SceneVideoAnalyzer) else []
    result = {
        "time_seconds": time,
        "baseline_score": baseline,
        "grid": {"rows": GRID, "cols": GRID, "deltas": deltas},
        "frame_jpeg_base64": base64.b64encode((frames / "frame_00001.jpg").read_bytes()).decode("ascii"),
        "model_calls": 1 + len(cells),
        "limitations": limitations,
    }
    if isinstance(analyzer, EfficientNetVideoAnalyzer):
        result["gradcam"] = _gradcam(analyzer.model_name, frames / "frame_00001.jpg", work)
        if result["gradcam"]:
            result["model_calls"] += 1
    return result


def _frame_scores(analyzer: VideoCommandAnalyzer, frames: Path) -> dict[str, float]:
    payload = _run(analyzer._runner_command(frames))
    scores = {}
    for item in payload.get("samples", []):
        score = float(item["fake_probability"])
        if not 0 <= score <= 1:
            raise ExplainError(502, "The model returned a score outside 0 to 1.")
        scores[str(item.get("path"))] = score
    return scores


def _gradcam(model_name: str, frame: Path, work: Path) -> dict | None:
    """Grad-CAM from the EfficientNet runner's --explain mode, for the unmasked frame only."""
    analyzer = analyzer_for(model_name, explain=True)
    single = work / "gradcam"
    single.mkdir()
    (single / "frame_00001.jpg").write_bytes(frame.read_bytes())
    try:
        payload = _run(analyzer._runner_command(single))
    except ExplainError:
        return None
    record = next((item.get("attribution") for item in payload.get("samples", []) if item.get("attribution")), None)
    if not isinstance(record, dict) or not record.get("heatmap") or not record.get("crop_jpeg_base64"):
        return None
    return {"heatmap": record["heatmap"], "crop_jpeg_base64": record["crop_jpeg_base64"],
            "target": record.get("target", "fake_logit_index_1"),
            "limitations": record.get("limitations", [])}


def _run(args: list[str]) -> dict:
    try:
        return json.loads(run_command(args, timeout=RUNNER_TIMEOUT))
    except subprocess.TimeoutExpired as exc:
        raise ExplainError(504, "The model took too long to score the masked inputs.") from exc
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError) as exc:
        raise ExplainError(502, "The model runner failed while scoring the masked inputs.") from exc


def _explain_audio(analyzer: AudioCommandAnalyzer, media: Path, samples: list[dict], work: Path) -> dict:
    import numpy as np

    source = work / "audio.wav"
    try:
        _ffmpeg(["-i", str(media), "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(source)])
    except (OSError, subprocess.SubprocessError) as exc:
        raise ExplainError(503, "The audio could not be extracted from this media.") from exc
    with wave.open(str(source), "rb") as stream:
        rate = stream.getframerate()
        audio = np.frombuffer(stream.readframes(stream.getnframes()), dtype=np.int16)
    duration = len(audio) / rate if rate else 0
    if duration <= 0:
        raise ExplainError(422, "The recording has no decodable audio.")
    # Only the stretch the model actually scored is worth masking (AASIST "first" mode reads ~4 s).
    ends = [item["end_time"] for item in samples if isinstance(item.get("end_time"), (int, float))]
    analyzed = min(duration, max(ends)) if ends else duration
    count = max(1, min(MAX_AUDIO_SPANS, int(analyzed / MIN_AUDIO_SPAN_SECONDS)))
    step = analyzed / count

    def score(path: Path) -> float:
        value = float(_run(analyzer._command(path))["fake_probability"])
        if not 0 <= value <= 1:
            raise ExplainError(502, "The model returned a score outside 0 to 1.")
        return value

    baseline = score(source)
    windows = []
    for index in range(count):
        start, end = index * step, analyzed if index == count - 1 else (index + 1) * step
        masked = audio.copy()
        masked[int(start * rate):int(end * rate)] = 0
        path = work / f"masked_{index:02d}.wav"
        with wave.open(str(path), "wb") as stream:
            stream.setnchannels(1)
            stream.setsampwidth(2)
            stream.setframerate(rate)
            stream.writeframes(masked.tobytes())
        value = score(path)
        windows.append({"start_time": round(start, 3), "end_time": round(end, 3),
                        "masked_score": value, "delta": round(baseline - value, 6)})
    limitations = list(AUDIO_LIMITATIONS)
    if analyzed < duration - 0.01:
        limitations.append(f"Only the first {analyzed:.2f} s were masked: that is the audio this model scored.")
    return {"time_seconds": None, "baseline_score": baseline, "windows": windows,
            "model_calls": 1 + count, "limitations": limitations}
