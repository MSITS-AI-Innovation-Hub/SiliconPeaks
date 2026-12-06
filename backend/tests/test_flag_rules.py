"""Per-model flag rules: a calibrated threshold is applied to the statistic it was fitted on."""
import json
import math
import sys
from pathlib import Path

import pytest
from deeptrace.analyzers import AASISTAudioAnalyzer
from deeptrace.analyzers.video import EfficientNetVideoAnalyzer
from deeptrace.ml.calibration import Calibration, CalibrationRegistry
from deeptrace.ml.detectors import detection_from_component
from deeptrace.ml.flag_rules import ANY_SAMPLE, MEAN, TOP_DECILE_MEAN, flag_score, top_decile_count
from deeptrace.schemas import MediaMetadata
from experiments.calibration_core import sigmoid, top_decile_logit

from tests.test_calibrated_thresholds import AUDIO, artifact

FACE = ('deepfakebench_efficientnet_b4', 'mean_aligned_face_frame_score', 'effnb4@rev', 'effnb4.pth#sha256=abc')
SHIPPED = Path(__file__).resolve().parents[1]/'calibrations'


def metadata(kind):
    return MediaMetadata(filename='x', media_kind=kind, content_type='video/mp4', size_bytes=1, sha256='0' * 64)


def with_rule(data, rule):
    data['app_policy']['flag_rule'] = rule
    return data


@pytest.mark.parametrize('n, k', [(1, 1), (10, 1), (11, 2), (15, 2), (30, 3), (31, 4), (120, 12)])
def test_top_decile_count_is_exact_ceiling(n, k):
    assert top_decile_count(n) == k


def test_flag_statistics():
    scores = [.1] * 18 + [.9, .7]
    assert flag_score(ANY_SAMPLE, scores) == .9
    assert flag_score(TOP_DECILE_MEAN, scores) == pytest.approx(.8)  # top 2 of 20
    assert flag_score(MEAN, scores) == pytest.approx(.17)
    assert flag_score(TOP_DECILE_MEAN, [.2, .95, .4]) == .95  # up to 10 samples it is the maximum


@pytest.mark.parametrize('z', [[3.0], [-2.0, 4.0, 1.0], [0.5 * i - 6 for i in range(37)], [30.0, 31.0]])
def test_calibration_statistic_matches_the_app(z):
    """The fitted threshold (log-odds) and the app's statistic (probability) describe the same quantity."""
    app = flag_score(TOP_DECILE_MEAN, [sigmoid(v) for v in z])
    if len(z) <= 10:
        assert top_decile_logit(z) == max(z)  # exact, even where sigmoid saturates
    else:
        assert sigmoid(top_decile_logit(z)) == pytest.approx(app, abs=1e-12)


def test_calibration_declares_its_flag_rule():
    rule = Calibration.from_artifact(with_rule(artifact(*AUDIO, .97), TOP_DECILE_MEAN))
    assert rule.flag_rule == TOP_DECILE_MEAN
    with pytest.raises(ValueError, match='Unknown flag rule'):
        Calibration.from_artifact(with_rule(artifact(*AUDIO, .97), 'median'))
    registry = CalibrationRegistry([rule, Calibration.from_artifact(artifact('x', 'mean_frame_score', 'v', 'c', .9))])
    assert registry.decision_threshold(*AUDIO, 'audio').flag_rule == TOP_DECILE_MEAN
    assert registry.decision_threshold('x', 'mean_frame_score', 'v', 'c', 'audio').flag_rule is None  # analyzer default


def test_shipped_flag_rules():
    rules = {c.version: c.flag_rule for c in CalibrationRegistry.load(SHIPPED)._all}
    assert rules == {'aasist_first-v1': None, 'aasist_full-v2': TOP_DECILE_MEAN, 'lfcc_lcnn_full-v2': TOP_DECILE_MEAN,
                     'efficientnet_b4-v2': TOP_DECILE_MEAN, 'community_forensics-v1': MEAN, 'cnn_gan_artifacts-v1': None}
    for name in ('aasist_full', 'lfcc_lcnn_full', 'efficientnet_b4'):
        assert 'top_decile_mean_v1' in json.loads((SHIPPED/f'{name}.json').read_text())['flag_statistic']


def registry_for(tmp_path, *artifacts):
    for i, data in enumerate(artifacts):
        (tmp_path/f'cal{i}.json').write_text(json.dumps(data))
    return CalibrationRegistry.load(tmp_path)


def audio_analyzer(tmp_path, scores):
    windows = [{'start_time': 4 * i, 'end_time': 4 * i + 4, 'fake_probability': s} for i, s in enumerate(scores)]
    payload = {'model_version': AUDIO[2], 'checkpoint': AUDIO[3], 'aggregation_method': AUDIO[1],
               'fake_probability': sum(scores) / len(scores), 'samples': windows}
    bridge = tmp_path/'audio_bridge.py'
    bridge.write_text(f'import json; print(json.dumps({payload!r}))')
    analyzer = AASISTAudioAnalyzer(f'{sys.executable} {bridge} {{audio_path}}', window_mode='full')
    analyzer.threshold_rules = registry_for(tmp_path, with_rule(artifact(*AUDIO, .97), TOP_DECILE_MEAN))
    return analyzer


def test_long_audio_needs_a_sustained_stretch(tmp_path):
    result = audio_analyzer(tmp_path, [.1] * 19 + [.99]).analyze(tmp_path/'a.wav', metadata('audio'))
    assert (result.flag_rule, result.threshold) == (TOP_DECILE_MEAN, .97)
    assert result.flag_score == pytest.approx(.545) and result.anomalies == [] and result.timestamps_seconds == []
    detection = detection_from_component(result, metadata('audio'), preprocessing_version='t')
    assert detection.findings == [] and detection.predicted_class == 'no_elevated_signal'


def test_long_audio_flags_and_localizes_a_sustained_stretch(tmp_path):
    result = audio_analyzer(tmp_path, [.1] * 18 + [.99, .98]).analyze(tmp_path/'a.wav', metadata('audio'))
    assert [a.code for a in result.anomalies] == ['ELEVATED_SPOOF_SCORE'] and '10%' in result.anomalies[0].description
    assert result.timestamps_seconds == [72.0, 76.0]
    detection = detection_from_component(result, metadata('audio'), preprocessing_version='t')
    assert [f.start_time for f in detection.findings] == [72.0, 76.0] and detection.predicted_class == 'possible_manipulation'


def test_short_audio_rule_equals_any_window(tmp_path):
    result = audio_analyzer(tmp_path, [.6, .98, .1]).analyze(tmp_path/'a.wav', metadata('audio'))
    assert result.flag_score == .98 and result.timestamps_seconds == [4.0]


def face_analyzer(tmp_path, scores, rule=TOP_DECILE_MEAN):
    samples = [{'path': f'frame_{i:06d}.jpg', 'fake_probability': s} for i, s in enumerate(scores, 1)]
    bridge = tmp_path/'face.py'
    bridge.write_text(f"import json; print(json.dumps({{'model_version': '{FACE[2]}', 'checkpoint': '{FACE[3]}', 'samples': {samples!r}}}))")
    analyzer = EfficientNetVideoAnalyzer(f'{sys.executable} {bridge} {{frames_dir}}')
    data = artifact(*FACE, .99, kind='video')
    analyzer.threshold_rules = registry_for(tmp_path, with_rule(data, rule) if rule else data)
    return analyzer


def test_face_single_spike_in_long_video_is_not_flagged(tmp_path):
    result = face_analyzer(tmp_path, [.2] * 59 + [.999]).analyze(tmp_path, metadata('video'))
    assert result.threshold == .99 and result.flag_score == pytest.approx((.999 + 5 * .2) / 6)
    assert result.anomalies == [] and result.timestamps_seconds == []
    assert any(n.startswith('Flag rule: mean of the highest-scoring 10%') for n in result.notes)
    detection = detection_from_component(result, metadata('video'), preprocessing_version='t')
    assert detection.findings == [] and detection.predicted_class == 'no_elevated_signal'


def test_face_sustained_stretch_is_flagged_at_those_frames(tmp_path):
    result = face_analyzer(tmp_path, [.2] * 54 + [.995] * 6).analyze(tmp_path, metadata('video'))
    assert [a.code for a in result.anomalies] == ['ELEVATED_FRAME_SCORE']
    assert result.timestamps_seconds == [float(i) for i in range(54, 60)]
    assert result.raw_score == pytest.approx((54 * .2 + 6 * .995) / 60)  # headline score stays the mean


def test_face_calibration_without_declared_rule_keeps_any_frame(tmp_path):
    result = face_analyzer(tmp_path, [.2] * 59 + [.999], rule=None).analyze(tmp_path, metadata('video'))
    assert result.flag_rule == ANY_SAMPLE and result.timestamps_seconds == [59.0]


def test_uncalibrated_defaults_are_unchanged(tmp_path):
    analyzer = face_analyzer(tmp_path, [.2] * 59 + [.6])
    analyzer.threshold_rules = None
    result = analyzer.analyze(tmp_path, metadata('video'))
    assert (result.flag_rule, result.threshold, result.timestamps_seconds) == (ANY_SAMPLE, .5, [59.0])
    assert not math.isclose(result.flag_score, result.raw_score)
