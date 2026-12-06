"""Audio calibration data handling; pure Python, no torch."""
import math
import random

import pytest
from experiments import audio_calibration as ac


def test_protocol_parsing_and_rejection():
    rows = ac.parse_protocol('LA_0069 LA_D_1 - - bonafide\nLA_0069 LA_D_2 - A01 spoof\n')
    assert rows == [{'id': 'LA_D_1', 'speaker': 'LA_0069', 'attack': '-', 'label': 0},
                    {'id': 'LA_D_2', 'speaker': 'LA_0069', 'attack': 'A01', 'label': 1}]
    with pytest.raises(ValueError):
        ac.parse_protocol('LA_0069 LA_D_1 - - maybe\n')
    with pytest.raises(ValueError, match='Duplicate'):
        ac.parse_protocol('a x - - bonafide\na x - A01 spoof\n')


def test_selection_is_deterministic_stratified_and_honours_exclusions():
    rows = [{'id': f'{s}-{a}-{i}', 'speaker': s, 'attack': a, 'label': int(a != '-')}
            for s in 'abcd' for a in ('-', 'A01', 'A02') for i in range(10)]
    first = ac.select_rows(rows, per_class=12, exclude={'a---0'})
    assert first == ac.select_rows(rows, per_class=12, exclude={'a---0'})
    assert sum(r['label'] == 0 for r in first) == 12 and sum(r['label'] for r in first) == 12
    assert 'a---0' not in {r['id'] for r in first}
    assert len({r['speaker'] for r in first if r['label'] == 0}) == 4
    assert ac.select_rows(rows) == sorted(rows, key=lambda r: r['id'])
    with pytest.raises(ValueError, match='available'):
        ac.select_rows(rows, per_class=1000)


def test_window_logits_match_runner_orientation():
    # AASIST: softmax(logits)[0] is spoof. LFCC: score is sigmoid(-bona fide logit).
    l0, l1 = 2.0, -1.0
    softmax0 = math.exp(l0) / (math.exp(l0) + math.exp(l1))
    assert ac.sigmoid(ac.window_logit('aasist', [l0, l1])) == pytest.approx(softmax0)
    assert ac.sigmoid(ac.window_logit('lfcc_lcnn', [1.5])) == pytest.approx(1 / (1 + math.exp(1.5)))
    stats = ac.statistics('lfcc_lcnn', [{'logits': [2.0]}, {'logits': [-3.0]}])
    assert stats['first'] == -2.0 and stats['max'] == 3.0 and stats['windows'] == 2
    assert ac.sigmoid(stats['mean']) == pytest.approx((ac.sigmoid(-2.0) + ac.sigmoid(3.0)) / 2)
    assert ac.window_logit('aasist', [40.0, -40.0]) == 80.0


def test_in_kernel_preview_groups_by_speaker():
    rng = random.Random(3)
    records = []
    for i in range(400):
        label = int(i % 4 != 0)
        z = 6 * rng.gauss(1 if label else -1, 1)
        records.append({'id': f'u{i}', 'speaker': f'S{(i // 4) % 8}', 'attack': 'A01' if label else '-',
                        'label': label, 'first': z, 'mean': z, 'max': z, 'top10': z, 'windows': 1})
    provenance = {'aasist': {'model_version': 'AASIST@rev', 'checkpoint': 'AASIST.pth#sha256=x', 'errors_excluded': 0}}
    artifact = ac.fit_policy('aasist_full', records, provenance)
    assert artifact['detector'] == 'aasist' and artifact['detector_id'] == 'aasist'
    assert artifact['provenance']['checkpoint'].endswith('=x') and artifact['validated'] is False
    assert artifact['group_cv']['folds'] == 5


def test_hosted_steps_refuse_to_run_on_a_mac(monkeypatch, tmp_path):
    from experiments import kaggle_banner as kb
    monkeypatch.setattr(kb.platform, 'system', lambda: 'Darwin')
    with pytest.raises(RuntimeError, match='hosted Kaggle'):
        ac.plan(tmp_path)
    with pytest.raises(RuntimeError, match='hosted Kaggle'):
        ac.setup_runtime(tmp_path, allow_downloads=True)
