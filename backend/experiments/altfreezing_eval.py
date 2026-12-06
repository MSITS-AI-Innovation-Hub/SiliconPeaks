"""Score AltFreezing on the FaceForensics++ c23 official validation and test splits.

Hosted-Kaggle experiment (offline, GPU when available). The validation split is for fitting a
calibration (same split and grouping as the EfficientNet-B4 calibration); the test split is a held-out
comparison only and is never used to fit or choose anything. The runner is the candidate app runner
`scripts/inference/altfreezing.py` with its default sampling (4 bursts of 32 consecutive frames within
the first 120 s). Writes per-file log-odds for `fit_calibration.py`; no media leaves Kaggle.
"""
from __future__ import annotations

from collections import Counter
import csv
import json
from pathlib import Path
import sys
import time

from experiments.calibration_core import logit, mean_logit
from experiments.face_calibration import DATASET_SLUG, read_index, smoke_rows

PROTOCOL_VERSION = 'ffpp_c23_altfreezing_eval_v1'
REPOS = ['AltFreezing']
MODELS = ['altfreezing/model.pth', 'altfreezing/mobilenet0.25_Final.pth',
          'altfreezing/mobilenet_224_model_best_gdconv_external.pth']
# Pure-Python dependencies of the upstream code that the Kaggle image may lack: (asset, module).
PACKAGES = [('portalocker-2.10.1-py3-none-any.whl', 'portalocker'), ('iopath-0.1.10.tar.gz', 'iopath'),
            ('yacs-0.1.8-py3-none-any.whl', 'yacs'), ('termcolor-2.5.0-py3-none-any.whl', 'termcolor'),
            ('tabulate-0.9.0-py3-none-any.whl', 'tabulate'),
            ('simplejson-3.20.1-cp313-cp313-manylinux_2_5_x86_64.manylinux1_x86_64.manylinux_2_17_x86_64'
             '.manylinux2014_x86_64.whl', 'simplejson'),
            ('fvcore-0.1.5.post20221221.tar.gz', 'fvcore'), ('filterpy-1.4.5.zip', 'filterpy')]


def file_statistics(samples):
    """Per-video log-odds from the scored bursts: logit of their mean (the runner's score) and the max."""
    z = [logit(s['fake_probability']) for s in samples if 'fake_probability' in s]
    return {'z_first': z[0], 'z_mean': mean_logit(z), 'z_max': max(z)}


def plan(run, split, size='smoke', face_input=None):
    from experiments import kaggle_banner as kb
    kb.cloud_only()
    if split not in {'val', 'test'}:
        raise ValueError('split must be val or test')
    root = kb.find_input(DATASET_SLUG, 'index.csv', face_input)
    rows = read_index((root/'index.csv').read_text(), split)
    if size == 'smoke':
        rows = smoke_rows(rows)
    missing = [r['path'] for r in rows if not (root/r['path']).is_file()]
    if missing:
        raise RuntimeError(f'{len(missing)} {split} videos missing, e.g. {missing[:3]}')
    frozen = {'protocol_version': PROTOCOL_VERSION, 'size': size, 'split': split, 'rows': rows,
              'dataset': 'kaggle abbasaliyev/ffpp-core-c23-videos', 'index_sha256': kb.digest(root/'index.csv'),
              'sampling': {'bursts': 4, 'clip': 32, 'max_seconds': 120}}
    key = kb.freeze(Path(run)/'plan.json', frozen)
    print(f'Plan {key[:12]} ({split}): {len(rows)} videos', dict(Counter(r['method'] for r in rows)), flush=True)
    return {'root': str(root), 'rows': rows, 'fingerprint': key, 'split': split}


def setup_runtime(runtime):
    from experiments import kaggle_banner as kb, kaggle_offline as ko
    kb.cloud_only()
    files = ko.install(runtime, REPOS, MODELS)
    installed = {module: ko.ensure_package(files, f'blobs/{asset}.bin', module, None, build_isolation=False)
                 for asset, module in PACKAGES}
    return {**installed, **ko.versions(['torch', 'torchvision', 'cv2', 'numpy', 'scipy']), 'device': ko.device()}


def score(runtime, run, planned, device='cpu'):
    from experiments import kaggle_banner as kb
    kb.cloud_only()
    backend = Path(runtime).resolve()/'backend'
    inference = backend/'scripts/inference'
    if str(inference) not in sys.path:
        sys.path.insert(0, str(inference))
    import altfreezing
    root = Path(planned['root'])
    path = Path(run)/'scores'/'altfreezing.jsonl'
    path.parent.mkdir(parents=True, exist_ok=True)
    done = set()
    if path.exists():
        done = {json.loads(line)['id'] for line in path.read_text().splitlines() if line.strip()}
    todo = [r for r in planned['rows'] if r['id'] not in done]
    started, errors = time.time(), 0
    print(f"altfreezing ({planned['split']}): {len(done)} done, {len(todo)} to score on {device}", flush=True)
    models = [str(backend/'models'/m) for m in MODELS]
    with path.open('a') as stream:
        for index, row in enumerate(todo, 1):
            record = dict(row)
            t0 = time.time()
            try:
                payload = altfreezing.main(['--repo', str(backend/'vendor/AltFreezing'), '--weights', models[0],
                    '--detector-weights', models[1], '--landmark-weights', models[2],
                    '--media', str(root/row['path']), '--device', device])
                scored = [s for s in payload['samples'] if 'fake_probability' in s]
                record.update(status='ok' if scored else 'abstain', model_version=payload['model_version'],
                              checkpoint=payload['checkpoint'], coverage=payload['coverage'],
                              samples=payload['samples'], notes=payload['notes'])
            except Exception as exc:  # recorded and counted, never replaced by a placeholder
                errors += 1
                record.update(status='error', error=f'{type(exc).__name__}: {exc}'[:500])
            record['seconds'] = round(time.time() - t0, 3)
            stream.write(json.dumps(record, allow_nan=False) + '\n')
            stream.flush()
            if index % 25 == 0:
                print(f'{index}/{len(todo)} ({(time.time()-started)/index:.2f}s/video, {errors} errors)', flush=True)
    print(f"altfreezing ({planned['split']}): finished, {errors} errors this session", flush=True)


def export_csv(run, planned):
    from experiments import kaggle_banner as kb
    latest = {}
    for line in (Path(run)/'scores'/'altfreezing.jsonl').read_text().splitlines():
        if line.strip():
            item = json.loads(line)
            latest[item['id']] = item
    expected = {r['id'] for r in planned['rows']}
    if set(latest) != expected:
        raise RuntimeError(f'{len(expected - set(latest))} planned videos are unscored')
    ok = [i for i in latest.values() if i['status'] == 'ok']
    versions = {(i['model_version'], i['checkpoint']) for i in ok}
    if len(versions) != 1:
        raise RuntimeError('Expected one model version/checkpoint in the run')
    (model_version, checkpoint), = versions
    status = Counter(i['status'] for i in latest.values())
    with (Path(run)/'per-file.csv').open('w', newline='') as stream:
        writer = csv.writer(stream)
        writer.writerow(['detector', 'id', 'group', 'label', 'method', 'z_first', 'z_mean', 'z_max',
                         'bursts_scored', 'seconds'])
        for item in sorted(ok, key=lambda i: i['id']):
            s = file_statistics(item['samples'])
            writer.writerow(['altfreezing', item['id'], item['group'], item['label'], item['method'],
                             s['z_first'], s['z_mean'], s['z_max'], item['coverage']['bursts_scored'], item['seconds']])
    kb.write_json(Path(run)/'provenance.json', {'altfreezing': {
        'model_version': model_version, 'checkpoint': checkpoint,
        'errors_excluded': status['error'], 'abstained_no_face': status['abstain']}})
    seconds = sorted(i['seconds'] for i in latest.values() if i['status'] == 'ok')
    summary = {'protocol_version': PROTOCOL_VERSION, 'plan_fingerprint': planned['fingerprint'],
               'split': planned['split'], 'status': dict(status),
               'abstained_by_label': dict(Counter(i['label'] for i in latest.values() if i['status'] == 'abstain')),
               'median_seconds_per_video': seconds[len(seconds) // 2] if seconds else None,
               'errors': [{'id': i['id'], 'error': i['error']} for i in latest.values() if i['status'] == 'error']}
    kb.write_json(Path(run)/'summary.json', summary)
    print(json.dumps(summary, indent=1)[:2000], flush=True)
    return summary
