"""Calibration math is pure Python; these run in the API environment without torch."""
import math
import random

import pytest
from experiments import calibration_core as cc


def synthetic(n_genuine=300, n_fake=900, groups=6, seed=1):
    # x ~ N(+-1, 1) has true equal-prior log-odds 2x; the "model" reports 6x (3x overconfident).
    rng = random.Random(seed)
    rows = []
    for i in range(n_genuine + n_fake):
        label = int(i >= n_genuine)
        z = 6 * rng.gauss(1 if label else -1, 1)
        rows.append({'id': f'u{i}', 'group': f'g{i % groups}', 'label': label,
                     'z_mean': z, 'z_max': z + abs(rng.gauss(0, .1))})
    return rows


def test_platt_recovers_known_overconfidence():
    rows = synthetic()
    z = [r['z_mean'] for r in rows]
    labels = [r['label'] for r in rows]
    weights = cc.balanced_weights(labels)
    slope, intercept = cc.fit_platt(z, labels, weights)
    assert slope == pytest.approx(1 / 3, abs=.06) and intercept == pytest.approx(0, abs=.25)
    raw = cc.weighted_quality([cc.sigmoid(v) for v in z], labels, weights)
    fitted = cc.weighted_quality([cc.apply_platt(v, slope, intercept) for v in z], labels, weights)
    assert fitted['nll'] < raw['nll'] and fitted['ece'] < raw['ece']
    assert cc.logit(cc.apply_platt(1.0, slope, intercept, prior=.1)) == pytest.approx(slope + intercept + cc.logit(.1))


def test_balanced_weights_and_mean_logit():
    weights = cc.balanced_weights([0, 1, 1, 1])
    assert weights[0] == pytest.approx(2) and sum(weights[1:]) == pytest.approx(2)
    with pytest.raises(ValueError):
        cc.balanced_weights([1, 1])
    assert cc.sigmoid(cc.mean_logit([2.0, -3.0])) == pytest.approx((cc.sigmoid(2) + cc.sigmoid(-3)) / 2)
    assert math.isfinite(cc.logit(1.0)) and math.isfinite(cc.logit(0.0))


def test_roc_thresholds_eer_and_false_alarm_cap():
    z = [-3, -2, -1, 0.5, 0, 1, 2, 3]
    labels = [0, 0, 0, 0, 1, 1, 1, 1]
    assert cc.auc(z, labels) == pytest.approx(15 / 16)
    assert cc.eer_point(z, labels)['eer'] == pytest.approx(.25)
    capped = cc.capped_point(z, labels, 0.0)
    assert capped == {'threshold_logit': 1, 'fpr': 0.0, 'tpr': .75}
    assert cc.rates(z, labels, capped['threshold_logit'])['fpr'] == 0.0
    assert cc.capped_point([1, 1], [0, 1], 0.0) is None


def test_group_folds_cover_both_classes_for_speakers_and_generators():
    # Audio: 20 speakers with genuine speech, spoofs for only 10 of them.
    audio = [{'group': f'S{s:02d}', 'label': 0} for s in range(20)] + [{'group': f'S{s:02d}', 'label': 1} for s in range(10)]
    folds = cc.group_folds(audio, 5)
    assert len(folds) == 5 and sorted(g for f in folds for g in f) == sorted({r['group'] for r in audio})
    for fold in folds:
        assert {r['label'] for r in audio if r['group'] in fold} == {0, 1}
    # Images: every group is single-class (generators vs. real sources); only 4 real sources.
    images = [{'group': f'gen{i}', 'label': 1} for i in range(21)] + [{'group': f'real{i}', 'label': 0} for i in range(4)]
    folds = cc.group_folds(images, 5)
    assert len(folds) == 4
    for fold in folds:
        assert {r['label'] for r in images if r['group'] in fold} == {0, 1}


def test_bootstrap_parameters_spread_around_the_point_fit():
    rows = synthetic(groups=12)
    params = cc.bootstrap_parameters(rows, 'z_mean', n=40)
    assert len(params) == 40 and all(a > 0 for a, _ in params)
    slopes = sorted(a for a, _ in params)
    assert slopes[0] < 1 / 3 < slopes[-1]


def test_fit_artifact_is_versioned_unvalidated_with_uncertainty_and_score_thresholds():
    rows = synthetic()
    artifact = cc.fit_artifact(name='x-v1', records=rows, display='z_mean', flag='z_max', detector_id='aasist',
        provenance={'model_version': 'AASIST@rev', 'checkpoint': 'AASIST.pth#sha256=x'}, dataset={'name': 'd'},
        score_input='z', flag_statistic='max', app_policy={'detector_id': 'aasist'}, limitations=['l'], bootstrap=30)
    assert artifact['schema'] == 'deeptrace_score_calibration_v1' and artifact['validated'] is False
    assert len(artifact['uncertainty']['parameters']) == 30
    for name in ('eer', 'fpr_cap_0.01', 'fpr_cap_0.05'):
        point = artifact['thresholds'][name]
        assert point['threshold_score'] == pytest.approx(cc.sigmoid(point['threshold_logit']))
    cv = artifact['group_cv']
    assert cv['folds'] == 5 and not cv['skipped_folds']
    transfer = cv['threshold_transfer_to_held_out_groups']['eer']
    assert transfer['fp'] + transfer['tn'] == 300 and transfer['tp'] + transfer['fn'] == 900
    assert cv['calibrated']['ece'] < cv['raw_score_as_probability']['ece']
    assert artifact['calibration_range']['z_p01'] < artifact['calibration_range']['z_p99']
