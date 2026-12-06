"""Fit score calibration for AASIST and LFCC-LCNN on the ASVspoof 2019 LA development partition.

Hosted-Kaggle experiment. The scoring half runs the unchanged production runners
(`scripts/inference/aasist.py`, `lfcc_lcnn.py`) in-process, so preprocessing,
windowing and score orientation are exactly the app's. The fitting half is pure
Python (no torch) and is unit-tested in the API environment.

What is fitted, per score policy:
- Platt scaling on the logit of the displayed score: p = sigmoid(slope * z + intercept),
  class-balanced (reference spoof prior 0.5) with Platt's smoothed targets.
- Candidate operating thresholds on the flag statistic: the ASVspoof EER point and
  bona-fide false-alarm caps. Thresholds are expressed on the existing 0-1 score scale.
Five speaker-group folds (each holding out both classes) estimate how both behave on unseen speakers.

LA dev contains only attacks A01-A06, which are also in the training partition.
Results are in-domain; they are not DPS validation and nothing here changes a live
default. The ASVspoof 2019 LA evaluation partition is never read.
"""
from __future__ import annotations

from collections import Counter, defaultdict
import csv
import json
import math
from pathlib import Path
import random
import shutil
import subprocess
import sys
import time
import zipfile

from experiments.calibration_core import FPR_CAPS, fit_artifact, mean_logit, sigmoid, top_decile_logit

SEED = 20261130
PROTOCOL_VERSION = 'asv2019_la_dev_audio_calibration_v1'
SCHEMA = 'deeptrace_score_calibration_v1'
DATASET_SLUG = 'asvpoof-2019-dataset-la'
DATASET_REFERENCE = 'anishsarkar22/asvpoof-2019-dataset-la version 1'
DEV_PROTOCOL = 'ASVspoof2019.LA.cm.dev.trl.txt'
DEV_AUDIO = 'LA/ASVspoof2019_LA_dev/flac/{id}.flac'
INPUT_MARKER = 'LA/ASVspoof2019_LA_eval/flac/LA_E_2581583.flac'  # same pinned mount as the banner run

REPOS = {
    'aasist': ('https://github.com/clovaai/aasist.git', 'a04c9863f63d44471dde8a6abcb3b082b07cd1d1'),
    'asvspoof2021': ('https://github.com/asvspoof-challenge/2021.git', '9b33f5eca887bd3bf629e3fb79428cd9bb7ac972'),
}
ASSETS = [
    {'destination': 'models/aasist/AASIST.pth', 'bytes': 1281532,
     'sha256': '51d2d9cf0738172f61e2a384ec50a54a55363240f67c971ed55a92435bc1a1c0',
     'url': 'https://huggingface.co/SpeechAntiSpoofingBenchmarks/AASIST/resolve/16774d458d86d2a021ae31646c1bf66a5331b53e/AASIST.pth'},
    {'destination': 'models/lfcc_lcnn/df_trained_network.pt', 'bytes': 1122125,
     'sha256': '7cee483813b118039cc3d63d24f744cf99303f5cfaffa5886eabecda91586b61',
     'url': 'https://www.dropbox.com/sh/gf3zp00qvdp3row/AABg4OUDKFvFonI-HmIzT5qIa/temp/asvspoof2021/df_trained_network.pt?dl=1'},
]
# detector -> (runner module, detector_id). Each detector is scored once with every window kept.
DETECTORS = {'aasist': ('aasist', 'aasist'), 'lfcc_lcnn': ('lfcc_lcnn', 'lfcc_lcnn_artifacts')}
# policy -> (detector, displayed-score statistic, flag statistic, app setting that selects it)
POLICIES = {
    'aasist_first': ('aasist', 'first', 'first', 'DEEPTRACE_AASIST_WINDOW_MODE=first (core profile)'),
    'aasist_full': ('aasist', 'mean', 'top10', 'DEEPTRACE_AASIST_WINDOW_MODE=full (all-model profile)'),
    'lfcc_lcnn_full': ('lfcc_lcnn', 'mean', 'top10', 'DEEPTRACE_VOCODER_ARTIFACT_COMMAND (full windows)'),
}


# ---------------------------------------------------------------- scores

def window_logit(detector, logits):
    """Spoof-oriented log-odds of one window, computed from raw logits (no softmax saturation)."""
    if detector == 'aasist':
        if len(logits) != 2:
            raise ValueError('AASIST windows need two logits')
        return float(logits[0]) - float(logits[1])  # softmax[0] is spoof
    if detector == 'lfcc_lcnn':
        if len(logits) != 1:
            raise ValueError('LFCC-LCNN windows need one bona-fide logit')
        return -float(logits[0])  # displayed score is sigmoid(-logit)
    raise ValueError('Unknown detector: ' + detector)


def statistics(detector, samples):
    """first / mean / max / top-decile statistics on the log-odds scale, mirroring the app's aggregation and flag rules."""
    if not samples:
        raise ValueError('No scored windows')
    z = [window_logit(detector, s['logits']) for s in samples]
    return {'first': z[0], 'mean': mean_logit(z), 'max': max(z), 'top10': top_decile_logit(z), 'windows': len(z)}


# ---------------------------------------------------------------- data

def parse_protocol(text):
    rows = []
    for number, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        fields = line.split()
        if len(fields) != 5 or fields[4] not in ('bonafide', 'spoof'):
            raise ValueError(f'Unexpected protocol line {number}')
        speaker, identifier, _, attack, label = fields
        rows.append({'id': identifier, 'speaker': speaker, 'attack': attack, 'label': int(label == 'spoof')})
    if len({r['id'] for r in rows}) != len(rows):
        raise ValueError('Duplicate utterance IDs in protocol')
    return rows


def select_rows(rows, per_class=None, exclude=(), seed=SEED):
    """All rows, or a deterministic speaker/attack-stratified subset of each class."""
    excluded = set(exclude)
    rows = sorted((r for r in rows if r['id'] not in excluded), key=lambda r: r['id'])
    if per_class is None:
        return rows
    rng = random.Random(seed)
    chosen = []
    for label in (0, 1):
        groups = defaultdict(list)
        for row in rows:
            if row['label'] == label:
                groups[(row['speaker'], row['attack'])].append(row)
        keys = sorted(groups)
        rng.shuffle(keys)
        for key in keys:
            rng.shuffle(groups[key])
        picked = []
        while len(picked) < per_class:
            before = len(picked)
            for key in keys:
                if groups[key] and len(picked) < per_class:
                    picked.append(groups[key].pop())
            if len(picked) == before:
                raise ValueError(f'Only {len(picked)} class-{label} rows available; requested {per_class}')
        chosen.extend(picked)
    return sorted(chosen, key=lambda r: r['id'])



# ---------------------------------------------------------------- fitting (in-kernel preview)

def fit_policy(name, records, provenance, bootstrap=0):
    """In-kernel preview artifact; the shipped artifact is refitted locally by fit_calibration.py."""
    detector, display, flag, setting = POLICIES[name]
    grouped = [{**r, 'group': r['speaker']} for r in records]
    artifact = fit_artifact(
        name=f'{name}-{PROTOCOL_VERSION}', records=grouped, display=display, flag=flag,
        detector_id=DETECTORS[detector][1], provenance=provenance[detector],
        dataset={'name': 'ASVspoof 2019 LA dev', 'reference': DATASET_REFERENCE, 'groups_are': 'speakers'},
        score_input=f'z = logit({display} window score), spoof-oriented, from raw window logits',
        flag_statistic=f'{flag} window log-odds', app_policy={'setting': setting},
        limitations=['In-domain LA dev (attacks A01-A06); preview only.'], bootstrap=bootstrap)
    artifact['detector'] = detector
    artifact['policy'] = name
    return artifact


# ---------------------------------------------------------------- hosted Kaggle execution

def _kb():
    from experiments import kaggle_banner
    return kaggle_banner


def setup_runtime(runtime, allow_downloads=False, device='cuda', offline=False):
    """Audio-only setup: two pinned upstream sources and two hash-pinned checkpoints.

    offline=True takes them from the attached private assets dataset (no network);
    otherwise they are cloned/downloaded inside Kaggle."""
    kb = _kb()
    kb.cloud_only()
    runtime = Path(runtime).resolve()
    if offline:
        from experiments import kaggle_offline
        kaggle_offline.install(runtime, list(REPOS), [a['destination'].removeprefix('models/') for a in ASSETS])
        return {'device': device, **kaggle_offline.versions(['torch', 'torchaudio', 'librosa', 'soundfile', 'numpy'])}
    if not allow_downloads:
        raise RuntimeError('Read the printed plan, then set ALLOW_CLOUD_DOWNLOADS=True to fetch sources and '
                           f'{sum(a["bytes"] for a in ASSETS)/1e6:.2f} MB of checkpoints inside Kaggle.')
    if not shutil.which('git'):
        raise RuntimeError('Kaggle runtime needs git')
    gpu = kb.gpu_info() if device == 'cuda' else None
    subprocess.run([sys.executable, '-m', 'pip', 'install', 'librosa==0.10.2.post1', 'soundfile==0.12.1'], check=True)
    if gpu:
        print('Matching torchaudio:', kb.ensure_torchaudio(gpu), flush=True)
    for name, (url, revision) in REPOS.items():
        target = runtime/'backend/vendor'/name
        if not target.exists():
            target.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run(['git', 'clone', '--filter=blob:none', '--no-checkout', url, str(target)], check=True)
            subprocess.run(['git', '-C', str(target), 'checkout', '--detach', revision], check=True)
        actual = subprocess.check_output(['git', '-C', str(target), 'rev-parse', 'HEAD'], text=True).strip()
        if actual != revision or subprocess.check_output(['git', '-C', str(target), 'status', '--porcelain'], text=True).strip():
            raise RuntimeError('Upstream source differs from pinned clean revision: ' + name)
    for asset in ASSETS:
        kb.fetch_verified(asset, runtime/'backend'/asset['destination'])
    return gpu


def plan(run, per_class=None, exclude=(), audio_input=None, expected_protocol_sha256=None):
    """Freeze the development selection. Reads only the dev protocol and checks every selected file exists."""
    kb = _kb()
    kb.cloud_only()
    root = kb.find_input(DATASET_SLUG, INPUT_MARKER, audio_input)
    protocols = list(root.rglob(DEV_PROTOCOL))
    if len(protocols) != 1:
        raise RuntimeError('Expected exactly one ' + DEV_PROTOCOL)
    protocol_sha = kb.digest(protocols[0])
    if expected_protocol_sha256 and protocol_sha != expected_protocol_sha256:
        raise RuntimeError('Mounted dev protocol differs from the pinned hash')
    rows = select_rows(parse_protocol(protocols[0].read_text()), per_class, exclude)
    missing = [r['id'] for r in rows if not (root/DEV_AUDIO.format(id=r['id'])).is_file()]
    if missing:
        raise RuntimeError(f'{len(missing)} selected dev files are missing, e.g. {missing[:3]}')
    frozen = {'protocol_version': PROTOCOL_VERSION, 'seed': SEED, 'dataset': DATASET_REFERENCE,
              'partition': 'ASVspoof 2019 LA dev', 'protocol_sha256': protocol_sha, 'per_class': per_class,
              'excluded_ids': sorted(set(exclude)), 'policies': {k: list(v) for k, v in POLICIES.items()},
              'fpr_caps': list(FPR_CAPS), 'repos': REPOS, 'assets': ASSETS, 'rows': rows}
    key = kb.freeze(Path(run)/'plan.json', frozen)
    counts = Counter(r['label'] for r in rows)
    print(f'Plan {key[:12]}: {counts[0]} bona fide, {counts[1]} spoof, '
          f'{len({r["speaker"] for r in rows})} speakers. Dev protocol SHA-256 {protocol_sha}.', flush=True)
    return {'root': str(root), 'rows': rows, 'fingerprint': key}


def score(runtime, run, planned, device='cuda', aasist_window='full', limit=None, audio_for=None):
    """Score every planned utterance with both runners, resumably, one JSON line per utterance.

    audio_for(root, row) gives each row's audio path; the default is the ASVspoof 2019 LA dev layout."""
    _kb().cloud_only()
    runtime = Path(runtime).resolve()
    inference = runtime/'backend/scripts/inference'
    if str(inference) not in sys.path:
        sys.path.insert(0, str(inference))
    import importlib
    modules = {name: importlib.import_module(module) for name, (module, _) in DETECTORS.items()}
    backend = runtime/'backend'
    argv = {
        'aasist': lambda audio: ['--repo', str(backend/'vendor/aasist'), '--weights', str(backend/ASSETS[0]['destination']),
                                 '--variant', 'aasist', '--device', device, '--window-mode', aasist_window, '--audio', str(audio)],
        'lfcc_lcnn': lambda audio: ['--repo', str(backend/'vendor/asvspoof2021'), '--weights', str(backend/ASSETS[1]['destination']),
                                    '--device', device, '--audio', str(audio)],
    }
    if aasist_window != 'full':
        raise ValueError('Score AASIST in full mode; the first-window policy is derived from window 0')
    root = Path(planned['root'])
    out = Path(run)/'scores'
    out.mkdir(parents=True, exist_ok=True)
    for detector, module in modules.items():
        path = out/f'{detector}.jsonl'
        done = set()
        if path.exists():
            done = {json.loads(line)['id'] for line in path.read_text().splitlines() if line.strip()}
        todo = [r for r in planned['rows'] if r['id'] not in done][:limit]
        started, errors = time.time(), 0
        print(f'{detector}: {len(done)} already scored, {len(todo)} to score', flush=True)
        with path.open('a') as stream:
            for index, row in enumerate(todo, 1):
                record = dict(row)
                try:
                    audio = audio_for(root, row) if audio_for else root/DEV_AUDIO.format(id=row['id'])
                    payload = module.main(argv[detector](audio))
                    samples = [{'start_time': s['start_time'], 'end_time': s['end_time'], 'logits': s['logits'],
                                'fake_probability': s['fake_probability']} for s in payload['samples']]
                    displayed = sum(sigmoid(window_logit(detector, s['logits'])) for s in samples) / len(samples)
                    if abs(displayed - payload['fake_probability']) > 1e-5:
                        raise RuntimeError('Recomputed score differs from the runner score')
                    record.update(status='ok', model_version=payload['model_version'], checkpoint=payload['checkpoint'],
                                  fake_probability=payload['fake_probability'], samples=samples,
                                  duration_seconds=payload['coverage']['duration_seconds'])
                except Exception as exc:  # recorded and counted, never replaced by a placeholder score
                    errors += 1
                    record.update(status='error', error=f'{type(exc).__name__}: {exc}'[:500])
                stream.write(json.dumps(record, allow_nan=False) + '\n')
                if index % 500 == 0:
                    stream.flush()
                    rate = index / (time.time() - started)
                    print(f'{detector}: {index}/{len(todo)} ({rate:.1f}/s, {errors} errors)', flush=True)
        print(f'{detector}: finished, {errors} errors this session', flush=True)


def load_scores(run, planned):
    expected = {r['id'] for r in planned['rows']}
    records, provenance, errors = {}, {}, {}
    for detector in DETECTORS:
        path = Path(run)/'scores'/f'{detector}.jsonl'
        latest = {}
        for line in path.read_text().splitlines():
            if line.strip():
                item = json.loads(line)
                latest[item['id']] = item
        if set(latest) != expected:
            raise RuntimeError(f'{detector}: {len(expected - set(latest))} planned utterances are unscored')
        failed = [i for i in latest.values() if i['status'] != 'ok']
        errors[detector] = [{'id': i['id'], 'error': i['error']} for i in failed]
        ok = [i for i in latest.values() if i['status'] == 'ok']
        if not ok:
            raise RuntimeError(f'{detector}: every utterance failed; first error: {failed[0]["error"]}')
        versions = {(i['model_version'], i['checkpoint']) for i in ok}
        if len(versions) != 1:
            raise RuntimeError(f'{detector}: mixed model versions/checkpoints in one run')
        (model_version, checkpoint), = versions
        provenance[detector] = {'model_version': model_version, 'checkpoint': checkpoint,
                                'errors_excluded': len(failed)}
        for item in ok:
            records.setdefault(detector, []).append({**{k: item[k] for k in ('id', 'speaker', 'attack', 'label')},
                                                     **statistics(detector, item['samples'])})
    return records, provenance, errors


def fit_all(run, planned):
    records, provenance, errors = load_scores(run, planned)
    out = Path(run)/'calibration'
    out.mkdir(parents=True, exist_ok=True)
    kb = _kb()
    results = {}
    for name, (detector, *_rest) in POLICIES.items():
        artifact = fit_policy(name, records[detector], provenance)
        artifact['plan_fingerprint'] = planned['fingerprint']
        kb.write_json(out/f'{name}.json', artifact)
        results[name] = artifact
        t = artifact['thresholds']
        print(f"{name}: slope {artifact['slope']:.4f} intercept {artifact['intercept']:.4f} | "
              f"EER {t['eer']['eer']:.4%} at score {t['eer']['threshold_score']:.6g} | "
              f"0.5 rule FPR {t['current_default_0_5']['fpr']:.4%} TPR {t['current_default_0_5']['tpr']:.4%}", flush=True)
    with (Path(run)/'per-file.csv').open('w', newline='') as stream:
        writer = csv.writer(stream)
        writer.writerow(['detector', 'id', 'speaker', 'attack', 'label', 'z_first', 'z_mean', 'z_max', 'z_top10', 'windows'])
        for detector, rows in records.items():
            for r in rows:
                writer.writerow([detector, r['id'], r['speaker'], r['attack'], r['label'],
                                 r['first'], r['mean'], r['max'], r['top10'], r['windows']])
    summary = {'protocol_version': PROTOCOL_VERSION, 'plan_fingerprint': planned['fingerprint'],
               'errors': errors, 'policies': {k: {'slope': v['slope'], 'intercept': v['intercept'],
                                                  'thresholds': v['thresholds'],
                                                  'group_cv': v['group_cv']}
                                              for k, v in results.items()}}
    kb.write_json(Path(run)/'summary.json', summary)
    return summary


def export(run, target=None):
    """Zip plan, scores, calibrations and summary. No audio or checkpoints."""
    run = Path(run)
    target = Path(target or run.with_suffix('.zip'))
    with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(run.rglob('*')):
            if path.is_file() and path.suffix in ('.json', '.jsonl', '.csv'):
                archive.write(path, path.relative_to(run.parent))
    print('Export:', target, f'{target.stat().st_size/1e6:.2f} MB', flush=True)
    return target
