"""In-the-Wild evaluation plan, Nes2Net records and kernel target; pure Python."""
import json
import math

import pytest
from experiments import itw_eval as iw

META = 'file,speaker,label\n0.wav,Alec Guinness,spoof\n1.wav,Alec Guinness,bona-fide\n2.wav,Ayn Rand,spoof\n3.wav,Ayn Rand,bona-fide\n'


def test_meta_maps_labels_to_release_folders():
    rows = iw.parse_meta(META)
    assert [(r['id'], r['label'], r['path']) for r in rows] == [
        ('0', 1, 'release_in_the_wild/fake/0.wav'), ('1', 0, 'release_in_the_wild/real/1.wav'),
        ('2', 1, 'release_in_the_wild/fake/2.wav'), ('3', 0, 'release_in_the_wild/real/3.wav')]
    with pytest.raises(ValueError):
        iw.parse_meta(META.replace('bona-fide', 'real'))


def test_smoke_rows_spread_over_speakers_and_are_deterministic():
    rows = iw.parse_meta('file,speaker,label\n' + ''.join(
        f'{i}.wav,S{i % 7},{"spoof" if i % 2 else "bona-fide"}\n' for i in range(200)))
    picked = iw.smoke_rows(rows, per_class=5)
    assert picked == iw.smoke_rows(rows, per_class=5)
    assert sum(r['label'] for r in picked) == 5 and len(picked) == 10
    assert len({r['speaker'] for r in picked if r['label']}) == 5


def test_nes2net_records_use_logits_and_check_the_runner_score(tmp_path):
    planned = {'rows': [{'id': '0'}, {'id': '1'}]}
    lines = [{'id': '0', 'speaker': 'A', 'label': 1, 'status': 'ok', 'model_version': 'r', 'checkpoint': 'c',
              'logits': [30.0, -10.0], 'fake_probability': 1.0},
             {'id': '1', 'speaker': 'A', 'label': 0, 'status': 'ok', 'model_version': 'r', 'checkpoint': 'c',
              'logits': [-1.0, 1.0], 'fake_probability': 1 / (1 + math.exp(2))}]
    (tmp_path/'scores').mkdir()
    (tmp_path/'scores'/'nes2net.jsonl').write_text(''.join(json.dumps(x) + '\n' for x in lines))
    records, provenance, errors = iw.nes2net_records(tmp_path, planned)
    assert [r['first'] for r in records] == [40.0, -2.0]  # not saturated at logit(1.0)
    assert provenance == {'model_version': 'r', 'checkpoint': 'c', 'errors_excluded': 0} and errors == []
    lines[1]['fake_probability'] = .9
    (tmp_path/'scores'/'nes2net.jsonl').write_text(''.join(json.dumps(x) + '\n' for x in lines))
    with pytest.raises(RuntimeError, match='disagree'):
        iw.nes2net_records(tmp_path, planned)


def test_itw_kernel_declares_internet_and_all_inputs(tmp_path):
    from experiments import build_calibration_kernels as bk
    bk.build('itw', 'someone', tmp_path)
    meta = json.loads((tmp_path/'kernel-metadata.json').read_text())
    assert meta['enable_internet'] is True and meta['enable_gpu'] is True
    assert meta['dataset_sources'] == ['abdallamohamed312/in-the-wild-audio-deepfake', 'tarbipyakurel/deeptrace-nes2net-assets',
                                       'tarbipyakurel/deeptrace-calibration-assets']
    bk.build('audio', 'someone', tmp_path/'audio')
    assert json.loads((tmp_path/'audio'/'kernel-metadata.json').read_text())['enable_internet'] is False
