"""Applying shipped calibration artifacts to detector results."""
import json
import math

import pytest
from deeptrace.ml.calibration import CalibrationRegistry, component_logodds
from deeptrace.reporting import calibration_phrase
from deeptrace.schemas import ComponentResult, ModelSample


def artifact(detector_id='aasist', aggregation='mean_nonoverlapping_window_score_v1', slope=.5, intercept=.2,
             checkpoint='AASIST.pth#sha256=abc', model_version='AASIST@rev'):
    draws = [[slope * (1 + d / 100), intercept + d / 50] for d in range(-20, 21)]
    return {'schema': 'deeptrace_score_calibration_v1', 'method': 'platt_logit', 'calibration_version': f'{detector_id}-v1',
            'slope': slope, 'intercept': intercept, 'uncertainty': {'parameters': draws},
            'app_policy': {'detector_id': detector_id, 'aggregation_method': aggregation, 'media_kinds': ['audio']},
            'provenance': {'model_version': model_version, 'checkpoint': checkpoint},
            'calibration_range': {'z_p01': -10, 'z_p99': 10}, 'data': {'name': 'ASVspoof 2019 LA dev'},
            'limitations': ['In-domain.']}


def component(score=.9, aggregation='mean_nonoverlapping_window_score_v1', checkpoint='AASIST.pth#sha256=abc',
              model_version='AASIST@rev', logits=None):
    return ComponentResult(component='audio', status='functional', model_name='AASIST', model_version=model_version,
        checkpoint=checkpoint, synthetic_confidence=score, detector_id='aasist', task='audio_spoof',
        aggregation_method=aggregation, threshold=.5,
        samples=[ModelSample(start_time=0, end_time=4, raw_score=score, raw_logits=logits,
                             predicted_class='possible_manipulation')])


@pytest.fixture
def registry(tmp_path):
    (tmp_path/'aasist_full.json').write_text(json.dumps(artifact()))
    return CalibrationRegistry.load(tmp_path)


def test_applies_platt_map_with_interval_without_touching_score_or_threshold(registry):
    result = registry.apply(component(.9), media_kind='audio')
    z = math.log(.9 / .1)
    expected = 1 / (1 + math.exp(-(.5 * z + .2)))
    assert result.calibrated_probability == pytest.approx(expected)
    low, high = result.calibration['interval']
    assert low <= result.calibrated_probability <= high and high - low > 0
    assert result.calibration['status'] == 'applied' and result.calibration['version'] == 'aasist-v1'
    assert result.calibration['reference_prior'] == .5 and result.calibration['outside_calibration_range'] is False
    assert (result.raw_score, result.threshold, result.anomalies) == (.9, .5, [])


def test_prior_retargets_probability(registry):
    base = registry.apply(component(.9), media_kind='audio').calibrated_probability
    low_prior = registry.apply(component(.9), prior=.1, media_kind='audio').calibrated_probability
    shift = math.log(base / (1 - base)) - math.log(low_prior / (1 - low_prior))
    assert shift == pytest.approx(math.log(9))


def test_not_applied_on_checkpoint_or_version_mismatch_or_other_policy(registry):
    other = registry.apply(component(checkpoint='AASIST.pth#sha256=other'), media_kind='audio')
    assert other.calibrated_probability is None and other.calibration['status'] == 'not_applied'
    assert registry.apply(component(model_version='AASIST-L@rev'), media_kind='audio').calibrated_probability is None
    untouched = registry.apply(component(aggregation='first_window_score'), media_kind='audio')
    assert untouched.calibrated_probability is None and untouched.calibration is None


def test_first_window_policy_uses_raw_logits_not_the_rounded_softmax():
    result = component(1.0, aggregation='first_window_score', logits=[30.0, -10.0])
    assert component_logodds(result) == 40.0
    assert component_logodds(component(.5)) == pytest.approx(0)


def test_registry_ignores_invalid_artifacts_and_missing_directory(tmp_path, caplog):
    bad = artifact()
    bad['slope'] = -1
    (tmp_path/'bad.json').write_text(json.dumps(bad))
    undeclared = artifact(aggregation='first_window_score')
    del undeclared['app_policy']['media_kinds']
    (tmp_path/'undeclared.json').write_text(json.dumps(undeclared))
    (tmp_path/'broken.json').write_text('{')
    assert len(CalibrationRegistry.load(tmp_path)) == 0
    assert len(CalibrationRegistry.load(tmp_path/'missing')) == 0
    assert len(CalibrationRegistry.load('')) == 0


def test_outside_range_is_flagged(registry):
    assert registry.apply(component(1 - 1e-9), media_kind='audio').calibration['outside_calibration_range'] is True


def test_report_phrase(registry):
    assert calibration_phrase(component()) == ''
    phrase = calibration_phrase(registry.apply(component(.9), media_kind='audio'))
    assert phrase.startswith(', calibrated probability ') and '95% interval' in phrase


def test_not_applied_to_other_media_kind(registry):
    soundtrack = registry.apply(component(.9), media_kind='video')
    assert soundtrack.calibrated_probability is None and soundtrack.calibration['status'] == 'not_applied'
    assert soundtrack.calibration['reason'] == 'Calibrated on audio recordings only, not on videos.'


def test_shipped_calibrations_declare_their_media_kind():
    from pathlib import Path
    registry = CalibrationRegistry.load(Path(__file__).parents[1]/'calibrations')
    kinds = {t['version']: t['media_kinds'] for t in registry.thresholds()}
    # Every kind the detector runs on: frame models on images and videos, audio models on audio and soundtracks.
    assert kinds == {'aasist_first-v1': ['audio', 'video'], 'aasist_full-v2': ['audio', 'video'], 'lfcc_lcnn_full-v2': ['audio', 'video'],
                     'community_forensics-v1': ['image', 'video'], 'cnn_gan_artifacts-v1': ['image', 'video'],
                     'efficientnet_b4-v2': ['image', 'video']}
    # Kinds the data did not come from carry a stated caveat.
    for c in registry._all:
        extra = set(c.media_kinds) - {'audio' if c.detector_id in ('aasist', 'lfcc_lcnn_artifacts') else
                                      'video' if c.detector_id == 'deepfakebench_efficientnet_b4' else 'image'}
        assert {kind for kind, _ in c.media_notes} == extra
