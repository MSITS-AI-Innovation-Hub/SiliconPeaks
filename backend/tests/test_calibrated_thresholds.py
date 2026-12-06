"""Calibrated decision thresholds and evidence-strength labels."""
import json
import sys
from pathlib import Path

import pytest
from deeptrace.analyzers import AASISTAudioAnalyzer, SceneVideoAnalyzer
from deeptrace.ml.calibration import CalibrationRegistry, evidence_strength
from deeptrace.ml.detectors import detection_from_component
from deeptrace.schemas import MediaMetadata

AUDIO = ('aasist', 'mean_nonoverlapping_window_score_v1', 'AASIST@rev', 'AASIST.pth#sha256=abc')
SCENE = ('community_forensics', 'mean_frame_score', 'cf@rev', 'cf.pt#sha256=def')


def artifact(detector_id, aggregation, model_version, checkpoint, threshold, kind='audio'):
    return {'schema': 'deeptrace_score_calibration_v1', 'method': 'platt_logit', 'calibration_version': f'{detector_id}-v1',
            'slope': 1.0, 'intercept': 0.0, 'uncertainty': {'parameters': [[1 + d / 100, d / 50] for d in range(-20, 21)]},
            'app_policy': {'detector_id': detector_id, 'aggregation_method': aggregation, 'media_kinds': [kind]},
            'provenance': {'model_version': model_version, 'checkpoint': checkpoint},
            'calibration_range': {'z_p01': -10, 'z_p99': 10}, 'data': {'name': 'benchmark dev'},
            'thresholds': {'fpr_cap_0.05': {'threshold_score': threshold, 'fpr': .049, 'tpr': .98}},
            'group_cv': {'threshold_transfer_to_held_out_groups': {'fpr_cap_0.05': {'fpr': .053}}}}


@pytest.fixture
def registry(tmp_path):
    (tmp_path/'audio.json').write_text(json.dumps(artifact(*AUDIO, .97)))
    (tmp_path/'scene.json').write_text(json.dumps(artifact(*SCENE, .88, kind='video')))
    (tmp_path/'loose.json').write_text(json.dumps(artifact('aasist', 'first_window_score', 'AASIST@rev', 'AASIST.pth#sha256=abc', .0004)))
    return CalibrationRegistry.load(tmp_path)


def metadata(kind):
    return MediaMetadata(filename='x', media_kind=kind, content_type='video/mp4', size_bytes=1, sha256='0' * 64)


def test_video_soundtrack_keeps_default_threshold(tmp_path, registry):
    analyzer = AASISTAudioAnalyzer(audio_bridge(tmp_path, AUDIO[2], [.6, .98, .1]), window_mode='full')
    analyzer.threshold_rules = registry
    assert analyzer.analyze(tmp_path/'a.wav', metadata('video')).threshold == .5


def test_threshold_only_for_matching_model_and_never_below_default(registry):
    rule = registry.decision_threshold(*AUDIO, 'audio')
    assert rule.threshold == .97 and rule.source == 'calibrated_fpr_cap_0_05:aasist-v1'
    assert '5.3% on held-out groups' in rule.note
    assert registry.decision_threshold('aasist', AUDIO[1], 'AASIST@other', AUDIO[3], 'audio') is None
    assert registry.decision_threshold('aasist', 'first_window_score', *AUDIO[2:], 'audio') is None  # 0.0004 would loosen 0.5
    assert registry.decision_threshold(*AUDIO, 'video') is None  # clean recordings say nothing about soundtracks
    applies = {t['aggregation_method']: t['applies'] for t in registry.thresholds() if t['detector_id'] == 'aasist'}
    assert applies == {AUDIO[1]: True, 'first_window_score': False}


def audio_bridge(tmp_path, model_version, scores):
    windows = [{'start_time': 4 * i, 'end_time': 4 * i + 4, 'fake_probability': s} for i, s in enumerate(scores)]
    payload = {'model_version': model_version, 'checkpoint': AUDIO[3], 'aggregation_method': AUDIO[1],
               'fake_probability': sum(scores) / len(scores), 'samples': windows}
    bridge = tmp_path/'audio_bridge.py'
    bridge.write_text(f'import json; print(json.dumps({payload!r}))')
    return f'{sys.executable} {bridge} {{audio_path}}'


def test_audio_analyzer_uses_calibrated_threshold(tmp_path, registry):
    analyzer = AASISTAudioAnalyzer(audio_bridge(tmp_path, AUDIO[2], [.6, .98, .1]), window_mode='full')
    analyzer.threshold_rules = registry
    result = analyzer.analyze(tmp_path/'a.wav', metadata('audio'))
    assert (result.threshold, result.threshold_source) == (.97, 'calibrated_fpr_cap_0_05:aasist-v1')
    assert result.timestamps_seconds == [4.0] and [s.predicted_class for s in result.samples][0] == 'no_elevated_signal'
    assert any(n.startswith('Calibrated threshold 0.97') for n in result.notes)
    findings = detection_from_component(result, metadata('audio'), preprocessing_version='t').findings
    assert [f.start_time for f in findings] == [4.0] and findings[0].threshold == .97


def test_audio_analyzer_keeps_default_for_other_checkpoint(tmp_path, registry):
    analyzer = AASISTAudioAnalyzer(audio_bridge(tmp_path, 'AASIST@other', [.6, .98, .1]), window_mode='full')
    analyzer.threshold_rules = registry
    result = analyzer.analyze(tmp_path/'a.wav', metadata('audio'))
    assert (result.threshold, result.threshold_source) == (.5, 'default_model_decision_rule')
    assert result.timestamps_seconds == [0.0, 4.0]


def test_scene_mean_rule_uses_calibrated_threshold(tmp_path, registry):
    samples = [{'path': f'frame_{i:06d}.jpg', 'fake_probability': s} for i, s in enumerate([.8, .9, .7], 1)]
    bridge = tmp_path/'scene.py'
    bridge.write_text(f"import json; print(json.dumps({{'model_version': '{SCENE[2]}', 'checkpoint': '{SCENE[3]}', 'samples': {samples!r}}}))")
    analyzer = SceneVideoAnalyzer(f'{sys.executable} {bridge} {{frames_dir}}')
    analyzer.threshold_rules = registry
    result = analyzer.analyze(tmp_path, metadata('video'))
    assert result.threshold == .88 and result.anomalies == [] and result.timestamps_seconds == []  # mean 0.8 < 0.88


@pytest.mark.parametrize('interval, label, supports', [
    ([.95, .99], 'moderate', 'manipulated'),        # LR >= 19
    ([.999, .9999], 'moderately strong', 'manipulated'),
    ([.55, .9], 'weak', 'manipulated'),
    ([.3, .7], 'inconclusive', None),
    ([.001, .02], 'moderate', 'genuine'),          # 1/LR >= 49
])
def test_evidence_strength_uses_cautious_end_of_interval(interval, label, supports):
    result = evidence_strength(interval)
    assert (result['label'], result['supports']) == (label, supports)


def test_evidence_strength_accounts_for_prior():
    assert evidence_strength([.95, .99], prior=.9)['label'] == 'weak'  # LR >= 2.1 against prior odds 9


def test_applied_calibration_carries_evidence(registry):
    from deeptrace.schemas import ComponentResult, ModelSample
    component = ComponentResult(component='audio', status='functional', model_name='AASIST', model_version=AUDIO[2],
        checkpoint=AUDIO[3], synthetic_confidence=.999, raw_score=.999, detector_id='aasist', task='audio_spoof',
        aggregation_method=AUDIO[1], samples=[ModelSample(start_time=0, end_time=4, raw_score=.999, predicted_class='possible_manipulation')])
    evidence = registry.apply(component, media_kind='audio').calibration['evidence']
    assert evidence['supports'] == 'manipulated' and evidence['scale'] == 'ENFSI 2015'


def test_media_note_extends_a_calibration_to_another_kind(tmp_path):
    data = artifact(*AUDIO, .97)
    note = 'Measured on clean speech, not soundtracks.'
    data['app_policy'].update(media_kinds=['audio', 'video'], media_notes={'video': note})
    (tmp_path/'audio.json').write_text(json.dumps(data))
    registry = CalibrationRegistry.load(tmp_path)
    video, audio = registry.decision_threshold(*AUDIO, 'video'), registry.decision_threshold(*AUDIO, 'audio')
    assert video.threshold == audio.threshold == .97
    assert video.note.endswith(note) and note not in audio.note
    analyzer = AASISTAudioAnalyzer(audio_bridge(tmp_path, AUDIO[2], [.6, .98, .1]), window_mode='full')
    analyzer.threshold_rules = registry
    result = registry.apply(analyzer.analyze(tmp_path/'a.wav', metadata('video')), media_kind='video')
    assert result.threshold == .97 and result.calibration['status'] == 'applied'
    assert note in result.calibration['limitations']


@pytest.mark.parametrize('notes', [{'image': 'x'}, {'video': ''}, ['video']])
def test_media_notes_must_name_declared_kinds(tmp_path, notes):
    data = artifact(*AUDIO, .97)
    data['app_policy'].update(media_kinds=['audio', 'video'], media_notes=notes)
    (tmp_path/'audio.json').write_text(json.dumps(data))
    assert len(CalibrationRegistry.load(tmp_path)) == 0  # rejected and logged, never half-applied


def test_shipped_community_forensics_threshold_uses_separate_calibration(tmp_path):
    path = Path(__file__).parents[1] / 'calibrations/community_forensics.json'
    data = json.loads(path.read_text())
    registry = CalibrationRegistry.load(path.parent)
    policy, provenance = data['app_policy'], data['provenance']
    for kind in ('image', 'video'):
        rule = registry.decision_threshold(policy['detector_id'], policy['aggregation_method'],
            provenance['model_version'], provenance['checkpoint'], kind)
        assert rule.threshold == .7
        assert rule.source.startswith('calibrated_separate:')
        assert '5% false alarms' not in rule.note
    point = next(p for p in registry.thresholds() if p['detector_id'] == 'community_forensics')
    assert point['threshold'] == .7 and point['fpr'] is None and point['tpr'] is None

    bridge = tmp_path / 'scene.py'
    for score, flagged in ((.69, False), (.70, True), (.80, True)):
        payload = {'model_version': provenance['model_version'], 'checkpoint': provenance['checkpoint'],
                   'samples': [{'path': 'frame_000001.jpg', 'fake_probability': score}]}
        bridge.write_text(f'import json; print(json.dumps({payload!r}))')
        analyzer = SceneVideoAnalyzer(f'{sys.executable} {bridge} {{frames_dir}}')
        analyzer.threshold_rules = registry
        result = analyzer.analyze(tmp_path, metadata('video'))
        assert result.threshold == .7
        assert bool(result.anomalies) is flagged
        assert result.threshold_validated is False
        findings = detection_from_component(result, metadata('video'), preprocessing_version='test').findings
        assert bool(findings) is flagged
        if findings:
            assert all(f.threshold == .7 for f in findings)
