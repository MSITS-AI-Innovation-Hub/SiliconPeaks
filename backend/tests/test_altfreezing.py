"""AltFreezing candidate runner helpers and evaluation statistics; no torch or checkpoints needed."""
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts/inference'))

import altfreezing as af  # noqa: E402
from experiments import altfreezing_eval as ae  # noqa: E402
from experiments.calibration_core import logit, sigmoid  # noqa: E402


def test_bursts_are_even_within_the_window_and_never_overlap_the_end():
    assert af.plan_bursts(3600, 30., 120, 4) == [(0, 32), (1189, 1221), (2379, 2411), (3568, 3600)]
    assert af.plan_bursts(7200, 30., 120, 4)[-1] == (3568, 3600)  # only the first 120 s
    assert af.plan_bursts(20, 25., 120, 4) == [(0, 20)]           # short clip: one padded burst
    assert af.plan_bursts(40, 25., 120, 4) == [(0, 32), (3, 35), (5, 37), (8, 40)]
    assert af.plan_bursts(0, 25., 120, 4) == []


def test_short_tracks_are_mirror_padded_like_the_authors_demo():
    assert af.windows(32) == [list(range(32))]
    assert len(af.windows(40)) == 9
    padded = af.mirror_pad(5)
    assert len(padded) == 5 + 2 * 31 and padded[31:36] == [0, 1, 2, 3, 4]
    assert all(0 <= i < 5 for i in padded)
    assert all(len(w) == 32 for w in af.windows(5))


def test_eval_statistics_match_the_runner_mean_of_burst_probabilities():
    samples = [{'fake_probability': .2}, {'fake_probability': .6}, {'start_time': 9}]  # unscored burst ignored
    stats = ae.file_statistics(samples)
    assert sigmoid(stats['z_mean']) == pytest.approx(.4)
    assert stats['z_max'] == pytest.approx(logit(.6)) and stats['z_first'] == pytest.approx(logit(.2))


def test_kernel_target_attaches_only_the_altfreezing_assets(tmp_path):
    from experiments import build_calibration_kernels as bk
    bk.build('altfreezing', 'someone', tmp_path)
    meta = json.loads((tmp_path / 'kernel-metadata.json').read_text())
    assert meta['dataset_sources'] == ['abbasaliyev/ffpp-core-c23-videos', 'tarbipyakurel/deeptrace-altfreezing-assets']
    assert meta['enable_internet'] is False and meta['is_private'] is True
    notebook = (tmp_path / 'deeptrace-altfreezing-calibration.ipynb').read_text()
    assert "('test', 'full')" in notebook and 'altfreezing_eval' in notebook


def test_package_assets_are_pinned_files():
    assert {m for _, m in ae.PACKAGES} >= {'fvcore', 'iopath', 'yacs', 'filterpy'}
    assert all(a.endswith(('.whl', '.tar.gz', '.zip')) for a, _ in ae.PACKAGES)


def test_burst_with_untrackable_faces_is_unscored_not_nan(monkeypatch):
    """Faces detected but no track: the burst must be unscored (None), never a NaN mean."""
    import types
    fake = types.ModuleType('fake')
    detector = types.SimpleNamespace(detect=lambda frames: [[('box', 'lm5', .9)] for _ in frames])
    predictor = lambda feeds: [None for _ in feeds]  # noqa: E731
    modules = {
        'test_tools.ct.detection.utils': types.SimpleNamespace(get_valid_faces=lambda d, thres: d),
        'test_tools.ct.operations': types.SimpleNamespace(multiple_tracking=lambda faces: [],
                                                          find_longest=lambda faces: ([], [])),
        'test_tools.ct.face_alignment': types.SimpleNamespace(
            LandmarkPredictor=types.SimpleNamespace(prepare_feed=lambda frame, box: None)),
        'test_tools.utils': types.SimpleNamespace(get_crop_box=None),
    }
    for name, module in modules.items():
        monkeypatch.setitem(sys.modules, name, module)
    torch = pytest.importorskip('torch')
    np = pytest.importorskip('numpy')
    frames = [np.zeros((64, 64, 3), dtype=np.uint8)] * 3
    score, windows, with_face = af.score_burst(frames, (None, detector, predictor, None), 'cpu')
    assert (score, windows, with_face) == (None, [], 3)
