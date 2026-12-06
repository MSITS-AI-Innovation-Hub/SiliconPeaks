"""Score Community Forensics and CNNDetection on sampled Community Forensics CompEval images.

Runs locally in `.venv-models` (CPU, as production). Images are staged exactly as the app
stages an uploaded still (`deeptrace.media.prepare_image`: bytes unchanged, named frame_*.jpg)
and scored by the unchanged runners. Writes per-file log-odds for `fit_calibration.py`.

    cd backend && .venv-models/bin/python -m experiments.image_calibration DATA_DIR RUN_DIR [--smoke]

DATA_DIR caches the shard index and the shard being scored (each shard is deleted after use).
CompEval (CC BY-NC-SA 4.0, OwensLab) is the Community Forensics authors' evaluation set:
21 generators paired with RAISE/COCO/FFHQ/LAION/ImageNet real images.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import csv
import io
import json
import math
from pathlib import Path
import random
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.request

REVISION = '7d4a74a88d2cac93b513c0853bf92c260eaceea0'
SHARDS = 413
URL = ('https://huggingface.co/datasets/OwensLab/CommunityForensics-Eval/resolve/' + REVISION +
       '/data/CompEval-{:05d}-of-00413.parquet')
SEED = 20261130
FAKE_PER_GENERATOR = 120
REAL_QUOTA = {'LAION': 900, 'coco': 400, 'imagenet': 400, 'ffhq': 400, 'RAISE': 250}
CNN_MAX_PIXELS = 4_000_000  # full-resolution ResNet-50 on larger stills exceeds this machine's memory
BACKEND = Path(__file__).resolve().parents[1]


def group_of(label, model_name, real_source):
    return f'gen:{model_name}' if label == 1 else f'real:{real_source}'


def build_index(path):
    """Read only metadata columns of every shard over HTTP range requests (no image bytes)."""
    import fsspec
    import pyarrow.parquet as pq
    from concurrent.futures import ThreadPoolExecutor
    fs = fsspec.filesystem('https', block_size=1 << 20)

    def one(i):
        with fs.open(URL.format(i)) as stream:
            table = pq.read_table(stream, columns=['label', 'model_name', 'real_source'])
        d = table.to_pydict()
        return i, Counter(group_of(*row) for row in zip(d['label'], d['model_name'], d['real_source']))

    with ThreadPoolExecutor(8) as pool:
        index = {str(i): dict(c) for i, c in pool.map(one, range(SHARDS))}
    Path(path).write_text(json.dumps(index))
    return index


def plan_shards(index, smoke=False):
    """Quota per group, filled from evenly spaced shards of that group. Deterministic."""
    quotas = {}
    for shard, counts in index.items():
        for group in counts:
            if group.startswith('gen:'):
                quotas[group] = FAKE_PER_GENERATOR
            else:
                quotas[group] = REAL_QUOTA.get(group[5:], 200)
    if smoke:  # pipeline check only; skip the multi-gigabyte RAISE/LAION shards
        quotas = {g: 5 for g in quotas if g not in ('real:RAISE', 'real:LAION')}
    shards_of = defaultdict(list)
    for shard, counts in index.items():
        for group, n in counts.items():
            shards_of[group].append((int(shard), n))
    wanted = defaultdict(dict)  # shard -> group -> how many to take
    for group, quota in sorted(quotas.items()):
        shards = sorted(shards_of[group])
        need = quota
        # Evenly spaced shards across the group's range first, then the rest, until the quota is covered.
        per_shard = sum(n for _, n in shards) / len(shards)
        picks = min(len(shards), max(1, math.ceil(quota / per_shard)))
        spread = sorted({round(j * (len(shards) - 1) / max(1, picks - 1)) for j in range(picks)})
        order = [shards[i] for i in spread] + [s for i, s in enumerate(shards) if i not in spread]
        for shard, available in order:
            if need <= 0:
                break
            take = min(available, need)
            wanted[shard][group] = take
            need -= take
    return {s: dict(g) for s, g in sorted(wanted.items())}, quotas


def select_rows(table_dict, wanted_groups, shard):
    rng = random.Random(f'{SEED}:{shard}')
    by_group = defaultdict(list)
    for i, row in enumerate(zip(table_dict['label'], table_dict['model_name'], table_dict['real_source'])):
        group = group_of(*row)
        if group in wanted_groups:
            by_group[group].append(i)
    chosen = []
    for group, take in sorted(wanted_groups.items()):
        rows = sorted(by_group[group], key=lambda i: table_dict['image_name'][i])
        rng.shuffle(rows)
        chosen.extend((group, i) for i in rows[:take])
    return chosen


def download(shard, directory):
    """Download one shard, resuming with HTTP Range after dropped connections."""
    target = Path(directory)/f'shard-{shard:05d}.parquet'
    if target.exists():
        return target
    part = target.with_suffix('.part')
    for attempt in range(8):
        offset = part.stat().st_size if part.exists() else 0
        headers = {'User-Agent': 'deeptrace-calibration'}
        if offset:
            headers['Range'] = f'bytes={offset}-'
        try:
            with urllib.request.urlopen(urllib.request.Request(URL.format(shard), headers=headers), timeout=120) as response:
                if offset and response.status != 206:
                    part.unlink()  # server ignored the range; restart cleanly
                    continue
                with part.open('ab') as stream:
                    shutil.copyfileobj(response, stream, 1 << 20)
            part.replace(target)
            return target
        except (OSError, urllib.error.URLError) as exc:
            print(f'shard {shard}: download interrupted ({type(exc).__name__}), retry {attempt + 1}', flush=True)
            time.sleep(min(60, 5 * (attempt + 1)))
    raise RuntimeError(f'shard {shard}: download failed after retries')


def score(data, run, smoke=False):
    sys.path.insert(0, str(BACKEND/'scripts/inference'))
    import commfor
    import cnn_artifacts
    import pyarrow.parquet as pq
    from PIL import Image
    data, run = Path(data), Path(run)
    data.mkdir(parents=True, exist_ok=True)
    (run/'scores').mkdir(parents=True, exist_ok=True)
    index_path = data/'index.json'
    index = json.loads(index_path.read_text()) if index_path.exists() else build_index(index_path)
    wanted, quotas = plan_shards(index, smoke)
    (run/'plan.json').write_text(json.dumps({'revision': REVISION, 'seed': SEED, 'quotas': quotas,
        'shards': wanted, 'cnn_max_pixels': CNN_MAX_PIXELS}, indent=1, sort_keys=True))
    outputs = {name: run/'scores'/f'{name}.jsonl' for name in ('community_forensics', 'cnn_gan_artifacts')}
    done = defaultdict(set)
    for name, path in outputs.items():
        if path.exists():
            done[name] = {json.loads(l)['id'] for l in path.read_text().splitlines() if l.strip()}
    commfor_args = ['--weights', str(BACKEND/'models/commfor/frontier.safetensors'),
                    '--config', str(BACKEND/'models/commfor/config.json'),
                    '--revision', (BACKEND/'models/commfor/frontier.revision').read_text().strip(), '--device', 'cpu']
    cnn_args = ['--repo', str(BACKEND/'vendor/CNNDetection'),
                '--weights', str(BACKEND/'models/cnn_artifacts/blur_jpg_prob0.5.pth'), '--device', 'cpu']
    boundary = json.loads((BACKEND/'models/commfor/config.json').read_text())['raw_logit_boundary']
    started = time.time()
    for n, (shard, groups) in enumerate(wanted.items(), 1):
        path = download(shard, data)
        table = pq.read_table(path, columns=['image_name', 'image_data', 'label', 'model_name', 'real_source',
                                             'architecture', 'format']).to_pydict()
        chosen = select_rows(table, groups, shard)
        work = Path(tempfile.mkdtemp(prefix='compeval-'))
        try:
            meta = {}
            for k, (group, i) in enumerate(chosen):
                item_id = f'{shard:05d}:{table["image_name"][i]}'
                frame = work/f'frame_{k:06d}.jpg'  # bytes unchanged, as deeptrace.media.prepare_image
                frame.write_bytes(table['image_data'][i])
                meta[frame.name] = {'id': item_id, 'group': group, 'label': int(table['label'][i]),
                                    'architecture': table['architecture'][i], 'format': table['format'][i]}
            todo = [f for f, m in meta.items() if m['id'] not in done['community_forensics']]
            if todo:
                batch = work/'commfor'
                batch.mkdir()
                for name in todo:
                    (batch/name).symlink_to(work/name)
                try:
                    payload = commfor.main([*commfor_args, '--frames', str(batch)])
                    records = [{**meta[s['path']], 'status': 'ok', 'z': s['logits'][0] - boundary,
                                'fake_probability': s['fake_probability']} for s in payload['samples']]
                    provenance_cf = {'model_version': payload['model_version'], 'checkpoint': payload['checkpoint']}
                except Exception as exc:
                    records = [{**meta[name], 'status': 'error', 'error': f'{type(exc).__name__}: {exc}'[:300]} for name in todo]
                    provenance_cf = None
                with outputs['community_forensics'].open('a') as stream:
                    for r in records:
                        stream.write(json.dumps({**r, **({'provenance': provenance_cf} if provenance_cf else {})}) + '\n')
            with outputs['cnn_gan_artifacts'].open('a') as stream:
                for name, m in meta.items():
                    if m['id'] in done['cnn_gan_artifacts']:
                        continue
                    single = work/f'cnn-{name}'
                    single.mkdir()
                    (single/'frame_000001.jpg').symlink_to(work/name)
                    try:
                        with Image.open(work/name) as image:
                            pixels = image.size[0] * image.size[1]
                        if pixels > CNN_MAX_PIXELS:
                            record = {**m, 'status': 'skipped_large', 'pixels': pixels}
                        else:
                            payload = cnn_artifacts.main([*cnn_args, '--frames', str(single)])
                            s = payload['samples'][0]
                            record = {**m, 'status': 'ok', 'z': s['logits'][0], 'fake_probability': s['fake_probability'],
                                      'provenance': {'model_version': payload['model_version'], 'checkpoint': payload['checkpoint']}}
                    except Exception as exc:
                        record = {**m, 'status': 'error', 'error': f'{type(exc).__name__}: {exc}'[:300]}
                    stream.write(json.dumps(record) + '\n')
        finally:
            shutil.rmtree(work, ignore_errors=True)
            path.unlink(missing_ok=True)
        print(f'shard {n}/{len(wanted)} ({shard}): {len(chosen)} images, {time.time()-started:.0f}s elapsed', flush=True)


def export(run):
    run = Path(run)
    rows, provenance, status = [], {}, {}
    for name in ('community_forensics', 'cnn_gan_artifacts'):
        latest = {}
        for line in (run/'scores'/f'{name}.jsonl').read_text().splitlines():
            if line.strip():
                item = json.loads(line)
                latest[item['id']] = item
        ok = [i for i in latest.values() if i['status'] == 'ok']
        versions = {(i['provenance']['model_version'], i['provenance']['checkpoint']) for i in ok}
        if len(versions) != 1:
            raise RuntimeError(f'{name}: expected one model version/checkpoint')
        (model_version, checkpoint), = versions
        status[name] = dict(Counter(i['status'] for i in latest.values()))
        provenance[name] = {'model_version': model_version, 'checkpoint': checkpoint,
                            'errors_excluded': status[name].get('error', 0),
                            'skipped_large': status[name].get('skipped_large', 0)}
        rows += [[name, i['id'], i['group'], i['label'], i['architecture'], i['z'], i['z'], i['z']] for i in ok]
    with (run/'per-file.csv').open('w', newline='') as stream:
        writer = csv.writer(stream)
        writer.writerow(['detector', 'id', 'group', 'label', 'architecture', 'z_first', 'z_mean', 'z_max'])
        writer.writerows(sorted(rows))
    (run/'provenance.json').write_text(json.dumps(provenance, indent=1))
    (run/'summary.json').write_text(json.dumps({'status': status}, indent=1))
    print(json.dumps(status))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('data', type=Path)
    parser.add_argument('run', type=Path)
    parser.add_argument('--smoke', action='store_true')
    args = parser.parse_args()
    score(args.data, args.run, args.smoke)
    export(args.run)
