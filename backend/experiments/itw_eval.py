"""Score AASIST, LFCC-LCNN and Nes2Net-X on the In-the-Wild audio deepfake dataset.

Hosted-Kaggle experiment (GPU, Internet for the Nes2Net environment only). In-the-Wild (Müller et al.,
Interspeech 2022) holds 31,779 clips of 54 public figures, real and deepfaked, collected online; none of
the three checkpoints was trained on it (all train on ASVspoof 2019 LA). It is the real-world
yardstick the LA dev calibrations lack.

AASIST and LFCC-LCNN run in the kernel's Python on the first GPU with the app runners (offline assets).
Nes2Net-X needs fairseq (prebuilt 0.12.2 wheel, Python 3.8 only), so it runs in a separate Python 3.8 environment (`nes2net_driver.py`) on the second GPU, concurrently.
Writes per-file log-odds for `fit_calibration.py`; no audio leaves Kaggle.
"""
from __future__ import annotations

from collections import Counter, defaultdict
import csv
import hashlib
import json
import os
from pathlib import Path
import random
import subprocess
import sys

from experiments.calibration_core import logit

PROTOCOL_VERSION = 'in_the_wild_audio_eval_v1'
DATASET_SLUG = 'in-the-wild-audio-deepfake'
DATASET_REFERENCE = 'kaggle abdallamohamed312/in-the-wild-audio-deepfake (official release_in_the_wild)'
META_SHA256 = '2e404150eff3cf171b766da81013a93248cbb219682fff420bbadb6b86a18795'
SEED = 20261201

NES2NET_REPO = ('https://github.com/Liu-Tianchi/Nes2Net_ASVspoof_ITW.git', 'c9fe1177f44040f002cb40def928332d2e261f1e')
# The authors pin fairseq@a5402130, which no longer builds against current toolchains; 0.12.2 ships a
# prebuilt cp38 wheel. The runner's strict state-dict load checks the architecture still matches exactly.
FAIRSEQ = 'fairseq==0.12.2'
XLSR = {'url': 'https://dl.fbaipublicfiles.com/fairseq/wav2vec/xlsr2_300m.pt', 'bytes': 3808868242,
        'sha256': 'b08927597f2c9eb2ebd7dcc3ac78ee4b5f6021cbac4b3a6c5a9deec445d80ed9'}
# Run inside the Python 3.8 environment: copy of the hash-verified XLS-R checkpoint whose task/model config
# keeps only fields fairseq 0.12.2 defines. Loading needs pickle (OmegaConf configs) and is limited to this file.
XLSR_COMPAT = """
import dataclasses, sys, torch
from omegaconf import OmegaConf
from fairseq.tasks.audio_pretraining import AudioPretrainingConfig
from fairseq.models.wav2vec.wav2vec2 import Wav2Vec2Config
state = torch.load(sys.argv[1], map_location='cpu')
for section, schema in (('task', AudioPretrainingConfig), ('model', Wav2Vec2Config)):
    known = {f.name for f in dataclasses.fields(schema)}
    cfg = OmegaConf.to_container(state['cfg'][section], resolve=False)
    keep = lambda k: k in known or k.startswith('_')  # '_name' selects the registered task/model
    dropped = sorted(k for k in cfg if not keep(k))
    state['cfg'][section] = OmegaConf.create({k: v for k, v in cfg.items() if keep(k)})
    print(section, 'dropped', dropped)
torch.save(state, sys.argv[2])
"""
NES2NET_WEIGHTS = {'name': 'nes2net_x_itw_5.15.pth', 'bytes': 1272037256,
                   'sha256': '891de3f03cd846a5d6b69a193889440e26a5dde4028c7c4ff3bc80273987a024'}


def parse_meta(text):
    rows = list(csv.DictReader(text.splitlines()))
    if not rows or set(rows[0]) != {'file', 'speaker', 'label'}:
        raise ValueError('Unexpected In-the-Wild meta.csv columns')
    out = []
    for r in rows:
        if r['label'] not in {'spoof', 'bona-fide'}:
            raise ValueError('Unknown label ' + r['label'])
        label = int(r['label'] == 'spoof')
        out.append({'id': Path(r['file']).stem, 'file': r['file'], 'speaker': r['speaker'], 'attack': 'itw',
                    'label': label, 'path': f"release_in_the_wild/{'fake' if label else 'real'}/{r['file']}"})
    if len({r['id'] for r in out}) != len(out):
        raise ValueError('Duplicate clip ids')
    return sorted(out, key=lambda r: int(r['id']) if r['id'].isdigit() else r['id'])


def smoke_rows(rows, per_class=30, seed=SEED):
    """A deterministic speaker-spread subset of each class."""
    rng = random.Random(seed)
    chosen = []
    for label in (0, 1):
        by_speaker = defaultdict(list)
        for r in rows:
            if r['label'] == label:
                by_speaker[r['speaker']].append(r)
        speakers = sorted(by_speaker)
        rng.shuffle(speakers)
        picked = [rng.choice(sorted(by_speaker[s], key=lambda r: r['id'])) for s in speakers][:per_class]
        chosen.extend(picked)
    return sorted(chosen, key=lambda r: r['id'])


def plan(run, size='smoke', audio_input=None):
    from experiments import kaggle_banner as kb
    kb.cloud_only()
    root = kb.find_input(DATASET_SLUG, 'meta.csv', audio_input)
    if kb.digest(root/'meta.csv') != META_SHA256:
        raise RuntimeError('In-the-Wild meta.csv differs from the pinned official release')
    rows = parse_meta((root/'meta.csv').read_text())
    if size == 'smoke':
        rows = smoke_rows(rows)
    missing = [r['path'] for r in rows if not (root/r['path']).is_file()]
    if missing:
        raise RuntimeError(f'{len(missing)} clips missing, e.g. {missing[:3]}')
    frozen = {'protocol_version': PROTOCOL_VERSION, 'size': size, 'dataset': DATASET_REFERENCE,
              'meta_sha256': META_SHA256, 'rows': rows}
    key = kb.freeze(Path(run)/'plan.json', frozen)
    print(f'Plan {key[:12]} ({size}): {len(rows)} clips', dict(Counter(r['label'] for r in rows)), flush=True)
    return {'root': str(root), 'rows': rows, 'fingerprint': key}


def audio_for(root, row):
    return Path(root)/row['path']


# ---------------------------------------------------------------- Nes2Net environment (Internet)

def _sha256(path):
    digest = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b''):
            digest.update(chunk)
    return digest.hexdigest()


def _find_weights(root='/kaggle/input'):
    found = sorted(Path(root).rglob(NES2NET_WEIGHTS['name']))
    if len(found) != 1:
        raise RuntimeError(f"Attach the private deeptrace-nes2net-assets dataset ({len(found)} copies found)")
    if found[0].stat().st_size != NES2NET_WEIGHTS['bytes'] or _sha256(found[0]) != NES2NET_WEIGHTS['sha256']:
        raise RuntimeError('Nes2Net checkpoint hash mismatch')
    return found[0]


def setup_nes2net(runtime, work='/tmp/nes2net'):
    """Python 3.8 + torch 2.1 (CUDA 12.1) + the prebuilt fairseq 0.12.2 wheel, pinned sources and checkpoints."""
    from experiments import kaggle_banner as kb
    kb.cloud_only()
    work = Path(work)
    work.mkdir(parents=True, exist_ok=True)
    venv = work/'py38'
    py = venv/'bin/python'
    run = lambda *cmd, **kw: subprocess.run([str(c) for c in cmd], check=True, **kw)  # noqa: E731
    if not py.exists():
        run(sys.executable, '-m', 'pip', 'install', '-q', 'uv==0.5.11')
        run(sys.executable, '-m', 'uv', 'venv', '-q', '-p', '3.8', '--seed', venv)
        run(sys.executable, '-m', 'uv', 'pip', 'install', '-q', '-p', py, 'torch==2.1.2', 'torchaudio==2.1.2',
            '--index-url', 'https://download.pytorch.org/whl/cu121')
        run(sys.executable, '-m', 'uv', 'pip', 'install', '-q', '-p', py, 'pip==23.3.2', 'setuptools<70', 'wheel',
            'cython<3', 'numpy<1.25', 'librosa==0.10.1', 'soundfile==0.12.1')
        # fairseq pins omegaconf/hydra versions whose metadata newer installers reject; use pip 23.3, wheel only.
        run(py, '-m', 'pip', 'install', '--only-binary', 'fairseq', FAIRSEQ)
    backend = Path(runtime).resolve()/'backend'
    repo = backend/'vendor/Nes2Net_ASVspoof_ITW'
    if not (repo/'.deeptrace-revision').is_file():
        url, revision = NES2NET_REPO
        run('git', 'clone', '-q', '--filter=blob:none', '--no-checkout', url, repo)
        run('git', '-C', repo, 'checkout', '-q', revision)
        (repo/'.deeptrace-revision').write_text(revision + '\n')
    xlsr = work/'xlsr2_300m.pt'
    if not xlsr.exists() or xlsr.stat().st_size != XLSR['bytes']:
        run('curl', '-sfL', '--retry', '5', '-o', xlsr, XLSR['url'])
    if _sha256(xlsr) != XLSR['sha256']:
        raise RuntimeError('XLS-R frontend hash mismatch')
    compat = work/'xlsr2_300m.fairseq0122.pt'
    if not compat.exists():
        # The released XLS-R config has keys newer than fairseq 0.12.2 (e.g. task.multiple_train_files); drop
        # keys the installed config dataclasses do not define. Only the architecture is used: the Nes2Net
        # checkpoint replaces every XLS-R weight under a strict state-dict load.
        run(py, '-c', XLSR_COMPAT, str(xlsr), str(compat))
    probe = subprocess.run([str(py), '-c', 'import torch, fairseq; print(torch.__version__, fairseq.__version__, '
                            'torch.cuda.device_count())'], capture_output=True, text=True, check=True).stdout.split()
    return {'python': str(py), 'repo': str(repo), 'xlsr': str(compat), 'xlsr_original_sha256': XLSR['sha256'],
            'weights': str(_find_weights()),
            'torch': probe[0], 'fairseq': probe[1], 'gpus': int(probe[2])}


def start_nes2net(runtime, run, planned, env, gpu='1'):
    """Launch the Python 3.8 driver in the background on one GPU; returns the Popen."""
    run = Path(run)
    (run/'scores').mkdir(parents=True, exist_ok=True)
    rows = run/'nes2net-rows.json'
    rows.write_text(json.dumps([{**r, 'audio': str(audio_for(planned['root'], r))} for r in planned['rows']]))
    driver = Path(runtime).resolve()/'backend/experiments/nes2net_driver.py'
    environ = {**os.environ, 'CUDA_VISIBLE_DEVICES': gpu}
    log = (run/'nes2net.log').open('a')
    return subprocess.Popen([env['python'], str(driver), '--runtime', str(runtime), '--rows', str(rows),
                             '--out', str(run/'scores'/'nes2net.jsonl'), '--repo', env['repo'], '--weights', env['weights'],
                             '--xlsr', env['xlsr'], '--device', 'cuda'], env=environ, stdout=log, stderr=subprocess.STDOUT)


# ---------------------------------------------------------------- export

def nes2net_records(run, planned):
    latest = {}
    for line in (Path(run)/'scores'/'nes2net.jsonl').read_text().splitlines():
        if line.strip():
            item = json.loads(line)
            latest[item['id']] = item
    if set(latest) != {r['id'] for r in planned['rows']}:
        raise RuntimeError('nes2net: planned clips are unscored')
    ok = [i for i in latest.values() if i['status'] == 'ok']
    versions = {(i['model_version'], i['checkpoint']) for i in ok}
    if len(versions) != 1:
        raise RuntimeError('nes2net: expected one model version/checkpoint')
    (model_version, checkpoint), = versions
    errors = [{'id': i['id'], 'error': i['error']} for i in latest.values() if i['status'] != 'ok']
    records = []
    for i in ok:
        spoof, bona = i['logits']
        z = float(spoof) - float(bona)  # softmax[0] is spoof
        if abs(1 / (1 + 2.718281828459045 ** -z) - i['fake_probability']) > 1e-4:
            raise RuntimeError('nes2net: logits disagree with the runner score')
        records.append({'id': i['id'], 'speaker': i['speaker'], 'attack': 'itw', 'label': i['label'],
                        'first': z, 'mean': z, 'max': z, 'top10': z, 'windows': 1})
    return records, {'model_version': model_version, 'checkpoint': checkpoint, 'errors_excluded': len(errors)}, errors


def export_all(run, planned):
    """per-file.csv for all three detectors plus provenance.json; the AASIST/LFCC part comes from audio_calibration."""
    from experiments import audio_calibration as ac, kaggle_banner as kb
    records, provenance, errors = ac.load_scores(run, planned)
    records['nes2net'], provenance['nes2net'], errors['nes2net'] = nes2net_records(run, planned)
    with (Path(run)/'per-file.csv').open('w', newline='') as stream:
        writer = csv.writer(stream)
        writer.writerow(['detector', 'id', 'speaker', 'attack', 'label', 'z_first', 'z_mean', 'z_max', 'z_top10', 'windows'])
        for detector, rows in records.items():
            for r in rows:
                writer.writerow([detector, r['id'], r['speaker'], r['attack'], r['label'],
                                 r['first'], r['mean'], r['max'], r['top10'], r['windows']])
    kb.write_json(Path(run)/'provenance.json', provenance)
    summary = {'protocol_version': PROTOCOL_VERSION, 'plan_fingerprint': planned['fingerprint'],
               'scored': {d: len(r) for d, r in records.items()}, 'errors': errors}
    kb.write_json(Path(run)/'summary.json', summary)
    print(json.dumps({k: v for k, v in summary.items() if k != 'errors'}), {d: len(e) for d, e in errors.items()}, flush=True)
    return summary


def quick_eer(run):
    """Per-detector EER on the first-window/mean statistic, printed for the log."""
    from experiments.calibration_core import auc, eer_point
    rows = list(csv.DictReader((Path(run)/'per-file.csv').read_text().splitlines()))
    for detector in sorted({r['detector'] for r in rows}):
        sel = [r for r in rows if r['detector'] == detector]
        labels = [int(r['label']) for r in sel]
        for stat in ('z_first', 'z_mean'):
            scores = [float(r[stat]) for r in sel]
            print(f"{detector} {stat}: EER {eer_point(scores, labels)['eer']:.2%} AUC {auc(scores, labels):.4f} "
                  f"(n={len(sel)})", flush=True)


__all__ = ['parse_meta', 'smoke_rows', 'plan', 'audio_for', 'setup_nes2net', 'start_nes2net', 'export_all', 'logit']
