"""Per-frame face detection and alignment, sequential or across a process pool, with identical output.

Only the dlib detection/alignment step is parallelised. Each frame is decoded and aligned by the same
function in both paths, so the crops, the frame order and the coverage counts are the same; scoring
stays sequential in the runner. Importable without ML dependencies (cv2/dlib load lazily), so the
helper can be unit-tested with a fake aligner.

dlib detectors and shape predictors are not picklable, so every pool process builds its own from a
picklable factory (``initializer``). Pools use the ``spawn`` start method: forking a process that has
already loaded torch/OpenMP can deadlock. A warm worker keeps its pool between requests.
"""
from __future__ import annotations

import atexit
import multiprocessing
import os
import threading
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
from time import perf_counter
from typing import Any, Callable, NamedTuple

from face_coverage import FaceCoverageTracker


class FrameAlignment(NamedTuple):
    name: str
    face: Any  # plain mode: aligned BGR crop; explain mode: face_geometry.align_face dict; None if unscored
    initial_faces: int | None  # faces the detector found in the source frame (FaceCoverageTracker)
    decode_seconds: float
    align_seconds: float


class DlibAligner:
    """The runner's existing per-frame steps: cv2.imread, then DeepfakeBench alignment."""

    def __init__(self, preprocessing, detector, predictor, explain: bool):
        self.preprocessing, self.detector, self.predictor, self.explain = preprocessing, detector, predictor, explain

    def read(self, path: Path):
        import cv2
        return cv2.imread(str(path))

    def align(self, tracker, image):
        if self.explain:
            from face_geometry import align_face
            return align_face(self.preprocessing, tracker, self.predictor, image, res=256)
        face, _, _ = self.preprocessing.extract_aligned_face_dlib(tracker, self.predictor, image, res=256)
        return face


def build_dlib_aligner(repo: str, landmarks: str, explain: bool, _identity=None) -> DlibAligner:
    """Pool-process factory: a fresh dlib detector, predictor and DeepfakeBench preprocessing module.

    ``_identity`` (the landmarks file's size and mtime) only keys the warm pool; it is not used here.
    """
    import importlib.util

    import cv2
    import dlib
    # The runner caps its own threads (OMP_NUM_THREADS and related, inherited here). Each pool process
    # does single-threaded OpenCV work, so N processes use about N cores.
    cv2.setNumThreads(1)
    spec = importlib.util.spec_from_file_location('deeptrace_face_pool', Path(repo) / 'preprocessing/preprocess.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return DlibAligner(module, dlib.get_frontal_face_detector(), dlib.shape_predictor(str(landmarks)), explain)


def align_frame(aligner, path: Path) -> FrameAlignment:
    """Decode and align one frame exactly as the sequential runner loop did."""
    started = perf_counter()
    image = aligner.read(path)
    decode_seconds = perf_counter() - started
    if image is None:
        raise ValueError('Unreadable frame: ' + Path(path).name)
    # A per-frame tracker records only what the detector saw in this frame; the runner merges the
    # counts into its request tracker in frame order (FaceCoverageTracker.record_frame).
    tracker = FaceCoverageTracker(aligner.detector)
    tracker.begin_frame()
    started = perf_counter()
    face = aligner.align(tracker, image)
    align_seconds = perf_counter() - started
    return FrameAlignment(Path(path).name, face, tracker.initial_faces, decode_seconds, align_seconds)


_POOL_ALIGNER = None


def _initialize(factory: Callable[..., Any], factory_args: tuple) -> None:
    global _POOL_ALIGNER
    _POOL_ALIGNER = factory(*factory_args)


def _align_in_pool(path: Path) -> FrameAlignment:
    return align_frame(_POOL_ALIGNER, path)


_pools: dict[tuple, ProcessPoolExecutor] = {}
_pools_lock = threading.Lock()


def _pool(workers: int, factory: Callable[..., Any], factory_args: tuple) -> ProcessPoolExecutor:
    key = (workers, factory.__module__, factory.__qualname__, factory_args)
    with _pools_lock:
        if key not in _pools:
            _pools[key] = ProcessPoolExecutor(max_workers=workers, mp_context=multiprocessing.get_context('spawn'),
                initializer=_initialize, initargs=(factory, factory_args))
        return _pools[key]


def _discard(pool: ProcessPoolExecutor) -> None:
    with _pools_lock:
        for key, value in list(_pools.items()):
            if value is pool:
                del _pools[key]
    pool.shutdown(wait=False, cancel_futures=True)


def shutdown_pools() -> None:
    with _pools_lock:
        pools = list(_pools.values())
        _pools.clear()
    for pool in pools:
        pool.shutdown(wait=True, cancel_futures=True)


atexit.register(shutdown_pools)


def align_frames(paths: list[Path], *, workers: int, local_aligner, factory: Callable[..., Any],
                 factory_args: tuple) -> list[FrameAlignment]:
    """Align every frame, in the order given.

    ``workers <= 1`` (the default) runs in this process with ``local_aligner``, exactly as before.
    Otherwise frames are spread over a process pool whose processes each build an aligner with
    ``factory(*factory_args)``; ``factory`` must be a picklable top-level function. Decoded frames are
    never returned (only crops), so memory stays bounded; callers that need a frame re-read it.
    """
    workers = min(workers, os.cpu_count() or 1)
    if workers <= 1 or len(paths) <= 1:
        return [align_frame(local_aligner, path) for path in paths]
    pool = _pool(workers, factory, factory_args)
    try:
        # map() yields results in input order, whatever order the processes finish in.
        return list(pool.map(_align_in_pool, paths))
    except BrokenProcessPool:
        _discard(pool)  # a crashed process (e.g. out of memory) must not poison later requests
        raise
