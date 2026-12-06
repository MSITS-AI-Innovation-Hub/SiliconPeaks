"""Parallel face detection/alignment returns exactly what the sequential path returns."""
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts/inference"))
sys.path.insert(0, str(Path(__file__).resolve().parent))  # spawned pool processes import the fakes

import face_pool  # noqa: E402
from face_coverage import FaceCoverageTracker  # noqa: E402
from face_pool_fakes import FakeAligner, build_fake_aligner  # noqa: E402


@pytest.fixture(autouse=True)
def stop_pools():
    yield
    face_pool.shutdown_pools()


def frames(tmp_path, specs):
    paths = []
    for index, spec in enumerate(specs, 1):
        path = tmp_path / f"frame_{index:06d}.jpg"
        path.write_text(spec)
        paths.append(path)
    return paths


# faces, alignable, delay: no face, unalignable face, several faces, decreasing delays
SPECS = ["1 1 0.08", "0 0 0.06", "2 1 0.04", "1 0 0.02", "3 1 0", "1 1 0", "0 1 0.01", "1 1 0.03"]


def run(paths, workers):
    return face_pool.align_frames(paths, workers=workers, local_aligner=FakeAligner("parent"),
        factory=build_fake_aligner, factory_args=("pool",))


def merged(results):
    tracker = FaceCoverageTracker(lambda *a: [])
    for item in results:
        tracker.record_frame(item.initial_faces, item.face is not None)
    return tracker.summary()


def test_pool_matches_sequential_crops_order_and_coverage(tmp_path, monkeypatch):
    monkeypatch.setattr(face_pool.os, "cpu_count", lambda: 4)
    paths = frames(tmp_path, SPECS)
    sequential = run(paths, 1)
    parallel = run(paths, 3)
    assert [item.name for item in parallel] == [path.name for path in paths]
    assert [(item.name, item.face, item.initial_faces) for item in parallel] == \
        [(item.name, item.face, item.initial_faces) for item in sequential]
    assert merged(parallel) == merged(sequential) == {
        "mode": "face_alignment_v1", "frames_sampled": 8, "frames_with_detected_face": 6,
        "frames_without_detected_face": 2, "frames_with_unalignable_face": 1, "frames_scored": 5, "complete": False}


def test_sequential_path_matches_the_original_single_tracker_loop(tmp_path):
    """The old runner loop used one tracker across frames; per-frame trackers merge to the same counts."""
    paths = frames(tmp_path, SPECS)
    aligner = FakeAligner("parent")
    tracker = FaceCoverageTracker(aligner.detector)
    original = []
    for path in paths:
        image = aligner.read(path)
        tracker.begin_frame()
        face = aligner.align(tracker, image)
        tracker.finish_frame(face is not None)
        original.append(face)
    results = run(paths, 1)
    assert [item.face for item in results] == original
    assert merged(results) == tracker.summary()


def test_warm_pool_is_reused_between_requests(tmp_path, monkeypatch):
    monkeypatch.setattr(face_pool.os, "cpu_count", lambda: 4)
    paths = frames(tmp_path, SPECS[:3])
    run(paths, 2)
    pools = dict(face_pool._pools)
    run(paths, 2)
    assert face_pool._pools == pools and len(pools) == 1


@pytest.mark.parametrize("workers", [1, 2])
def test_unreadable_frame_fails_in_both_paths(tmp_path, monkeypatch, workers):
    monkeypatch.setattr(face_pool.os, "cpu_count", lambda: 4)
    paths = frames(tmp_path, ["1 1 0", "unreadable", "1 1 0"])
    with pytest.raises(ValueError, match="Unreadable frame: frame_000002.jpg"):
        run(paths, workers)


def test_single_core_hosts_stay_sequential(tmp_path, monkeypatch):
    monkeypatch.setattr(face_pool.os, "cpu_count", lambda: 1)
    run(frames(tmp_path, SPECS[:2]), 4)
    assert face_pool._pools == {}


def test_adapter_passes_workers_only_when_parallel(tmp_path):
    from deeptrace.analyzers.video import EfficientNetVideoAnalyzer
    command = "python efficientnetb4.py --frames {frames_dir}"
    assert "--face-detect-workers" not in EfficientNetVideoAnalyzer(command)._runner_command(tmp_path)
    args = EfficientNetVideoAnalyzer(command, face_detect_workers=4)._runner_command(tmp_path)
    assert args[-2:] == ["--face-detect-workers", "4"]
    with pytest.raises(ValueError):
        EfficientNetVideoAnalyzer(command, face_detect_workers=0)


def test_runner_accepts_the_workers_flag():
    source = (ROOT / "scripts/inference/efficientnetb4.py").read_text()
    assert "--face-detect-workers" in source and "align_frames(" in source
