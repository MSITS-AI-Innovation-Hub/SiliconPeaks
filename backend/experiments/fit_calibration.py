"""Fit the shipped calibration artifacts from a Kaggle scoring run's per-file log-odds.

Usage from backend/:
    .venv/bin/python -m experiments.fit_calibration RUN_DIRECTORY [--out calibrations]

RUN_DIRECTORY is an unzipped Kaggle result folder holding `per-file.csv` and either
`provenance.json` ({detector: {model_version, checkpoint}}) or the kernel's
`calibration/*.json` files (whose `provenance` is reused). Writes one
`<policy>.json` per policy whose detector appears in the CSV.
"""
from __future__ import annotations

import argparse
import csv
import json
from pathlib import Path

from experiments.calibration_core import fit_artifact

ASV_DEV = {'name': 'ASVspoof 2019 LA dev (official partition)',
           'source': 'kaggle anishsarkar22/asvpoof-2019-dataset-la v1',
           'protocol_sha256': '2fedaebf1ba3ae1a9bb7d3ec916804ac237b4eee063a27fa92e6549f03d129c7',
           'license': 'ODC-By 1.0', 'groups_are': 'speakers'}
ASV_LIMITS = ['ASVspoof 2019 LA dev: attacks A01-A06 also appear in training, so this is in-domain. '
              'Unseen attacks, codecs, channels and DPS recordings are expected to shift scores.']
COMPEVAL = {'name': 'Community Forensics CompEval (authors\' evaluation set), sampled shards',
            'source': 'huggingface OwensLab/CommunityForensics-Eval', 'license': 'CC BY-NC-SA 4.0',
            'groups_are': 'generators (fake) and paired real-image sources (genuine)'}
COMPEVAL_LIMITS = ['Still images (RAISE/COCO/FFHQ/LAION and 21 generators); app video frames are JPEG-encoded '
                   'and resampled, and newer video generators are not represented.']
FFPP_VAL = {'name': 'FaceForensics++ c23, official validation split',
            'source': 'kaggle abbasaliyev/ffpp-core-c23-videos v2', 'license': 'FaceForensics++ research terms',
            'groups_are': 'connected source-video pairs'}
FFPP_LIMITS = ['FF++ c23 validation split only: the released checkpoint may have used it for model selection, '
               'so calibration may be optimistic. Other manipulation methods and DPS footage will shift scores.']
SOUNDTRACK_NOTE = {'video': 'Video soundtracks are scored with the same 16 kHz mono extraction, but this threshold was measured on clean speech clips; compressed, mixed or noisy soundtracks may raise false alarms.'}
FACE_NOTE = {'image': 'A still image is scored as one aligned face, so the top-decile mean is that face's score; the threshold was measured on FF++ c23 video frames, so photos and single frames may score differently (fewer false alarms but lower recall than on video is expected).'}
FRAMES_NOTE = {'video': 'Video frames are scored like still images, but the threshold applies to the mean over sampled frames and was measured on single images; video compression and resampling may shift scores.'}
COMMON_LIMITS = ['Reference prior 0.5: probabilities assume real and fake are equally likely a priori.',
                 'Thresholds are development candidates, not DPS-validated operating points.']

POLICIES = {
    'aasist_first': dict(detector='aasist', detector_id='aasist', display='z_first', flag='z_first',
        app_policy={'aggregation_method': 'first_window_score', 'media_kinds': ['audio', 'video'], 'media_notes': SOUNDTRACK_NOTE}, dataset=ASV_DEV, limitations=ASV_LIMITS,
        score_input='z = spoof logit - bona fide logit of the first 64,600-sample window',
        flag_statistic='first window log-odds'),
    'aasist_full': dict(detector='aasist', detector_id='aasist', display='z_mean', flag='z_top10', version=2,
        app_policy={'aggregation_method': 'mean_nonoverlapping_window_score_v1', 'media_kinds': ['audio', 'video'], 'media_notes': SOUNDTRACK_NOTE, 'flag_rule': 'top_decile_mean_v1'}, dataset=ASV_DEV, limitations=ASV_LIMITS,
        score_input='z = logit(mean window spoof softmax)', flag_statistic='top-decile-mean window log-odds (top_decile_mean_v1)'),
    'lfcc_lcnn_full': dict(detector='lfcc_lcnn', detector_id='lfcc_lcnn_artifacts', display='z_mean', flag='z_top10', version=2,
        app_policy={'aggregation_method': 'mean_nonoverlapping_window_score_v1', 'media_kinds': ['audio', 'video'], 'media_notes': SOUNDTRACK_NOTE, 'flag_rule': 'top_decile_mean_v1'}, dataset=ASV_DEV, limitations=ASV_LIMITS,
        score_input='z = logit(mean window sigmoid(-bona fide logit))', flag_statistic='top-decile-mean window log-odds (top_decile_mean_v1)'),
    'community_forensics': dict(detector='community_forensics', detector_id='community_forensics', display='z_mean',
        flag='z_mean', app_policy={'aggregation_method': 'mean_frame_score', 'media_kinds': ['image', 'video'], 'media_notes': FRAMES_NOTE}, dataset=COMPEVAL, limitations=COMPEVAL_LIMITS,
        score_input='z = logit(mean frame sigmoid(logit - raw_logit_boundary))', flag_statistic='mean frame log-odds'),
    'cnn_gan_artifacts': dict(detector='cnn_gan_artifacts', detector_id='cnn_gan_artifacts', display='z_mean',
        flag='z_mean', app_policy={'aggregation_method': 'mean_frame_score', 'media_kinds': ['image', 'video'], 'media_notes': FRAMES_NOTE}, dataset=COMPEVAL, limitations=COMPEVAL_LIMITS,
        score_input='z = logit(mean frame sigmoid(logit))', flag_statistic='mean frame log-odds'),
    'efficientnet_b4': dict(detector='efficientnet_b4', detector_id='deepfakebench_efficientnet_b4', display='z_mean',
        flag='z_top10', version=2, app_policy={'aggregation_method': 'mean_aligned_face_frame_score', 'media_kinds': ['image', 'video'],
                                               'media_notes': FACE_NOTE, 'flag_rule': 'top_decile_mean_v1'}, dataset=FFPP_VAL,
        limitations=FFPP_LIMITS, score_input='z = logit(mean aligned-face softmax[1])',
        flag_statistic='top-decile-mean aligned-frame log-odds (top_decile_mean_v1)'),
    # Candidate only (no app adapter yet): fit with --out outside calibrations/.
    'altfreezing': dict(detector='altfreezing', detector_id='altfreezing', display='z_mean', flag='z_mean',
        app_policy={'aggregation_method': 'mean_burst_score_v1', 'media_kinds': ['video'], 'flag_rule': 'mean'},
        dataset=FFPP_VAL, limitations=FFPP_LIMITS,
        score_input='z = logit(mean over 32-frame bursts of sigmoid(final_output))',
        flag_statistic='mean-burst log-odds (mean)'),
}


def read_rows(path):
    rows = []
    with Path(path).open(newline='') as stream:
        for row in csv.DictReader(stream):
            record = {'detector': row['detector'], 'id': row['id'], 'label': int(row['label']),
                      'group': row.get('group') or row['speaker']}
            for key, value in row.items():
                if key.startswith('z_'):
                    record[key] = float(value)
            rows.append(record)
    return rows


def read_provenance(run):
    run = Path(run)
    if (run/'provenance.json').is_file():
        return json.loads((run/'provenance.json').read_text())
    provenance = {}
    for path in sorted((run/'calibration').glob('*.json')):
        item = json.loads(path.read_text())
        provenance[item['detector']] = item['provenance']
    if not provenance:
        raise FileNotFoundError('No provenance.json or calibration/*.json in ' + str(run))
    return provenance


def fit_run(run, out, bootstrap=200):
    rows = read_rows(Path(run)/'per-file.csv')
    provenance = read_provenance(run)
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    written = []
    for name, spec in POLICIES.items():
        records = [r for r in rows if r['detector'] == spec['detector']]
        if not records:
            continue
        source = provenance[spec['detector']]
        artifact = fit_artifact(
            name=f"{name}-v{spec.get('version', 1)}", records=records, display=spec['display'], flag=spec['flag'],
            detector_id=spec['detector_id'],
            provenance={'model_version': source['model_version'], 'checkpoint': source['checkpoint'],
                        'errors_excluded': source.get('errors_excluded', 0)},
            dataset=spec['dataset'], score_input=spec['score_input'], flag_statistic=spec['flag_statistic'],
            app_policy={'detector_id': spec['detector_id'], **spec['app_policy']},
            limitations=[*spec['limitations'], *COMMON_LIMITS], bootstrap=bootstrap)
        path = out/f'{name}.json'
        path.write_text(json.dumps(artifact, indent=1, sort_keys=True, allow_nan=False) + '\n')
        cv = artifact['group_cv']
        print(f"{name}: n={len(records)} slope={artifact['slope']:.4f} intercept={artifact['intercept']:.4f} "
              f"AUC={artifact['in_sample']['auc']:.4f} EER={artifact['thresholds']['eer']['eer']:.4%} "
              f"CV-ECE raw={cv['raw_score_as_probability']['ece']:.4f} -> {cv['calibrated']['ece']:.4f}")
        written.append(path)
    return written


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run', type=Path)
    parser.add_argument('--out', type=Path, default=Path(__file__).resolve().parents[1]/'calibrations')
    parser.add_argument('--bootstrap', type=int, default=200)
    args = parser.parse_args()
    fit_run(args.run, args.out, args.bootstrap)
