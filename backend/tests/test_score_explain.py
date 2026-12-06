"""On-demand occlusion explanations. Real ffmpeg builds the masked inputs; the model runner is faked."""
import json
import shutil
import subprocess
import wave
from pathlib import Path

import pytest

from deeptrace import score_explain
from deeptrace.config import settings
from deeptrace.score_explain import ExplainError, explain_run

needs_ffmpeg = pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg required")


def ffmpeg(*args):
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", *args], check=True, capture_output=True)


@pytest.fixture
def clip(tmp_path) -> Path:
    path = tmp_path / "clip.mp4"
    ffmpeg("-f", "lavfi", "-i", "testsrc=size=160x120:rate=5:duration=3",
           "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000:duration=3",
           "-shortest", "-pix_fmt", "yuv420p", str(path))
    return path


@needs_ffmpeg
def test_frame_occlusion_reports_each_cells_score_change_and_blank_cells_where_the_model_did_not_score(
        monkeypatch, clip):
    monkeypatch.setattr(settings, "scene_command", "fake-scene --frames {frames_dir}")
    seen = {}

    def fake_runner(args, timeout):
        frames = Path(args[args.index("--frames") + 1])
        names = sorted(path.name for path in frames.glob("frame_*.jpg"))
        seen["names"] = names
        # frame_00002 masks the top-left cell; frame_00003 (next cell) is "not scored".
        scores = {"frame_00002.jpg": 0.4}
        return json.dumps({"samples": [{"path": name, "fake_probability": scores.get(name, 0.9)}
                                       for name in names if name != "frame_00003.jpg"]})

    monkeypatch.setattr(score_explain, "run_command", fake_runner)
    result = explain_run(media=clip, media_kind="video", model_name=score_explain.SceneVideoAnalyzer.model_name,
                         modality="video", threshold=0.5, samples=[], time_seconds=1.0)
    assert len(seen["names"]) == 17  # baseline plus a 4x4 grid, scored in one runner call
    assert result["method"] == "occlusion" and result["time_seconds"] == 1.0
    assert result["baseline_score"] == 0.9 and result["model_calls"] == 17
    deltas = result["grid"]["deltas"]
    assert deltas[0][0] == pytest.approx(0.5) and deltas[0][1] is None and deltas[3][3] == 0
    assert result["frame_jpeg_base64"]
    assert "gradcam" not in result
    assert any("center-crop" in note for note in result["limitations"])
    assert "not forensic localization" in result["caveat"]


@needs_ffmpeg
def test_frame_occlusion_defaults_to_the_highest_scoring_sample(monkeypatch, clip):
    monkeypatch.setattr(settings, "gan_artifact_command", "fake --frames {frames_dir}")
    monkeypatch.setattr(score_explain, "run_command", lambda args, timeout: json.dumps({"samples": [
        {"path": path.name, "fake_probability": 0.7} for path in Path(args[-1]).glob("frame_*.jpg")]}))
    result = explain_run(media=clip, media_kind="video", model_name=score_explain.GANArtifactAnalyzer.model_name,
                         modality="video", threshold=0.5, time_seconds=None,
                         samples=[{"start_time": 0.0, "raw_score": 0.2}, {"start_time": 2.0, "raw_score": 0.8}])
    assert result["time_seconds"] == 2.0


@needs_ffmpeg
def test_unscored_baseline_frame_is_refused_instead_of_returning_an_empty_map(monkeypatch, clip):
    monkeypatch.setattr(settings, "scene_command", "fake --frames {frames_dir}")
    monkeypatch.setattr(score_explain, "run_command", lambda args, timeout: json.dumps({"samples": []}))
    with pytest.raises(ExplainError) as error:
        explain_run(media=clip, media_kind="video", model_name=score_explain.SceneVideoAnalyzer.model_name,
                    modality="video", threshold=0.5, samples=[], time_seconds=0.0)
    assert error.value.status_code == 422


@needs_ffmpeg
def test_audio_occlusion_silences_each_span_of_the_scored_audio(monkeypatch, clip):
    monkeypatch.setattr(settings, "vocoder_artifact_command", "fake --audio {audio_path}")

    def fake_runner(args, timeout):
        with wave.open(args[-1], "rb") as stream:
            data = stream.readframes(stream.getnframes())
            rate = stream.getframerate()
        # The "model" only reacts to the first quarter second.
        first = data[: int(rate * 0.25) * 2]
        return json.dumps({"fake_probability": 0.8 if any(first) else 0.3})

    monkeypatch.setattr(score_explain, "run_command", fake_runner)
    result = explain_run(media=clip, media_kind="video", model_name=score_explain.VocoderArtifactAnalyzer.model_name,
                         modality="audio", threshold=0.5, time_seconds=None,
                         samples=[{"start_time": 0.0, "end_time": 2.0, "raw_score": 0.8}])
    windows = result["windows"]
    assert len(windows) == 8 and windows[0]["start_time"] == 0 and windows[-1]["end_time"] == 2.0
    assert windows[0]["delta"] == pytest.approx(0.5) and all(item["delta"] == 0 for item in windows[1:])
    assert result["model_calls"] == 9
    assert any("first 2.00 s" in note for note in result["limitations"])


def test_runs_that_cannot_be_rerun_are_refused(monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "scene_command", None)
    media = tmp_path / "x.mp4"
    with pytest.raises(ExplainError) as mock:
        explain_run(media=media, media_kind="video", model_name="Mock", modality="video", threshold=0.5,
                    samples=[], time_seconds=None, development_mock=True)
    assert mock.value.status_code == 409
    with pytest.raises(ExplainError) as unknown:
        explain_run(media=media, media_kind="video", model_name="Retired model", modality="video", threshold=0.5,
                    samples=[], time_seconds=None)
    assert unknown.value.status_code == 409
    with pytest.raises(ExplainError) as unconfigured:
        explain_run(media=media, media_kind="video", model_name=score_explain.SceneVideoAnalyzer.model_name,
                    modality="video", threshold=0.5, samples=[], time_seconds=None)
    assert unconfigured.value.status_code == 503
