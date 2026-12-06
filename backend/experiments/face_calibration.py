"""Score DeepfakeBench EfficientNet-B4 on the FaceForensics++ c23 official validation split.

Hosted-Kaggle experiment (offline). Frames are sampled exactly as the app samples them
(`deeptrace.media.prepare_video`: one frame per second, at most 120, full-range JPEG q2),
then the unchanged production runner aligns the largest face and scores each frame.
Writes per-file log-odds for `fit_calibration.py`; the FF++ train and test splits are never read.
"""
from __future__ import annotations

from collections import Counter, defaultdict
import csv
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

from experiments.calibration_core import logit, mean_logit, top_decile_logit

PROTOCOL_VERSION = 'ffpp_c23_val_face_calibration_v1'
DATASET_SLUG = 'ffpp-core-c23-videos'
REPOS = ['DeepfakeBench']
MODELS = ['efficientnetb4/effnb4_best.pth', 'efficientnetb4/shape_predictor_81_face_landmarks.dat']
FRAME_INTERVAL_SECONDS = 1
MAX_FRAMES = 120
# Same arguments as deeptrace.media.prepare_video (tests/test_face_calibration.py keeps them in sync).
FFMPEG_FRAME_ARGS = ['-vf', f'fps=1/{FRAME_INTERVAL_SECONDS}', '-frames:v', str(MAX_FRAMES),
                     '-pix_fmt', 'yuvj420p', '-q:v', '2']
FFMPEG_SINGLE_FRAME_ARGS = ['-frames:v', '1', '-pix_fmt', 'yuvj420p', '-q:v', '2']


def source_groups(video_ids):
    """Union-find over FF++ identities: '004_982' joins source videos 004 and 982."""
    parent = {}

    def find(x):
        parent.setdefault(x, x)
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for video_id in video_ids:
        parts = video_id.split('_')
        for part in parts:
            find(part)
        for part in parts[1:]:
            a, b = find(parts[0]), find(part)
            if a != b:
                parent[max(a, b)] = min(a, b)
    return {video_id: 'ffpp:' + find(video_id.split('_')[0]) for video_id in video_ids}


def read_index(text, split='val'):
    rows = list(csv.DictReader(text.splitlines()))
    if not rows or set(rows[0]) != {'video_id', 'method', 'label', 'split', 'path'}:
        raise ValueError('Unexpected FF++ index columns')
    chosen = [r for r in rows if r['split'] == split]
    groups = source_groups([r['video_id'] for r in chosen])
    return [{'id': f"{r['method'] or 'original'}/{r['video_id']}", 'video_id': r['video_id'],
             'method': r['method'] or 'original', 'label': int(r['label']), 'path': r['path'],
             'group': groups[r['video_id']]} for r in chosen]


def smoke_rows(rows, per_method=2):
    out = []
    by_method = defaultdict(list)
    for r in sorted(rows, key=lambda r: r['id']):
        by_method[r['method']].append(r)
    for method in sorted(by_method):
        out.extend(by_method[method][:per_method * (3 if method == 'original' else 1)])
    return out


def extract_frames(video, frames, ffmpeg='ffmpeg'):
    subprocess.run([ffmpeg, '-nostdin', '-v', 'error', '-i', str(video), *FFMPEG_FRAME_ARGS,
                    str(frames/'frame_%06d.jpg')], check=True, capture_output=True, text=True, timeout=300)
    if not any(frames.glob('frame_*.jpg')):
        subprocess.run([ffmpeg, '-nostdin', '-v', 'error', '-i', str(video), *FFMPEG_SINGLE_FRAME_ARGS,
                        str(frames/'frame_000001.jpg')], check=True, capture_output=True, text=True, timeout=300)
    return len(list(frames.glob('frame_*.jpg')))


def file_statistics(samples):
    z = [logit(s['fake_probability']) for s in samples]
    return {'z_first': z[0], 'z_mean': mean_logit(z), 'z_max': max(z), 'z_top10': top_decile_logit(z)}


def plan(run, size='smoke', face_input=None):
    from experiments import kaggle_banner as kb
    kb.cloud_only()
    root = kb.find_input(DATASET_SLUG, 'index.csv', face_input)
    rows = read_index((root/'index.csv').read_text())
    if size == 'smoke':
        rows = smoke_rows(rows)
    missing = [r['path'] for r in rows if not (root/r['path']).is_file()]
    if missing:
        raise RuntimeError(f'{len(missing)} validation videos missing, e.g. {missing[:3]}')
    frozen = {'protocol_version': PROTOCOL_VERSION, 'size': size, 'dataset': 'kaggle abbasaliyev/ffpp-core-c23-videos',
              'index_sha256': kb.digest(root/'index.csv'), 'split': 'val', 'rows': rows,
              'frame_args': FFMPEG_FRAME_ARGS}
    key = kb.freeze(Path(run)/'plan.json', frozen)
    print(f'Plan {key[:12]}: {len(rows)} videos', dict(Counter(r['method'] for r in rows)), flush=True)
    return {'root': str(root), 'rows': rows, 'fingerprint': key}


def setup_runtime(runtime):
    from experiments import kaggle_banner as kb, kaggle_offline as ko
    kb.cloud_only()
    files = ko.install(runtime, REPOS, MODELS)
    installed = {'efficientnet_pytorch': ko.ensure_package(files, 'blobs/efficientnet_pytorch-0.7.1.tar.gz.bin',
                                                           'efficientnet_pytorch', None, build_isolation=False)}
    try:  # the app pins dlib 19.24.6; build it offline when the image carries another version
        installed['dlib'] = ko.ensure_package(files, 'blobs/dlib-19.24.6.tar.gz.bin', 'dlib', '19.24.6', build_isolation=False)
    except subprocess.CalledProcessError as exc:
        installed['dlib'] = ko.versions(['dlib'])['dlib'] + f' (19.24.6 build failed: exit {exc.returncode})'
    return {**installed, **ko.versions(['torch', 'cv2', 'numpy', 'skimage']), 'device': ko.device()}


def score(runtime, run, planned, device='cpu', workers=4):
    from experiments import kaggle_banner as kb
    kb.cloud_only()
    backend = Path(runtime).resolve()/'backend'
    inference = backend/'scripts/inference'
    if str(inference) not in sys.path:
        sys.path.insert(0, str(inference))
    import efficientnetb4
    root = Path(planned['root'])
    path = Path(run)/'scores'/'efficientnet_b4.jsonl'
    path.parent.mkdir(parents=True, exist_ok=True)
    done = set()
    if path.exists():
        done = {json.loads(line)['id'] for line in path.read_text().splitlines() if line.strip()}
    todo = [r for r in planned['rows'] if r['id'] not in done]
    started, errors = time.time(), 0
    print(f'efficientnet_b4: {len(done)} done, {len(todo)} to score on {device}', flush=True)
    with path.open('a') as stream:
        for index, row in enumerate(todo, 1):
            record = dict(row)
            work = Path(tempfile.mkdtemp(prefix='ffpp-frames-'))
            try:
                sampled = extract_frames(root/row['path'], work)
                payload = efficientnetb4.main(['--repo', str(backend/'vendor/DeepfakeBench'),
                    '--weights', str(backend/'models'/MODELS[0]), '--landmarks', str(backend/'models'/MODELS[1]),
                    '--frames', str(work), '--device', device, '--face-detect-workers', str(workers)])
                samples = [{'path': s['path'], 'fake_probability': s['fake_probability']} for s in payload['samples']]
                record.update(status='ok' if samples else 'abstain', frames_sampled=sampled,
                              model_version=payload['model_version'], checkpoint=payload['checkpoint'],
                              coverage=payload.get('coverage'), samples=samples)
            except Exception as exc:  # recorded and counted, never replaced by a placeholder
                errors += 1
                record.update(status='error', error=f'{type(exc).__name__}: {exc}'[:500])
            finally:
                shutil.rmtree(work, ignore_errors=True)
            stream.write(json.dumps(record, allow_nan=False) + '\n')
            stream.flush()
            if index % 25 == 0:
                print(f'{index}/{len(todo)} ({(time.time()-started)/index:.1f}s/video, {errors} errors)', flush=True)
    print(f'efficientnet_b4: finished, {errors} errors this session', flush=True)


def export_csv(run, planned):
    from experiments import kaggle_banner as kb
    latest = {}
    for line in (Path(run)/'scores'/'efficientnet_b4.jsonl').read_text().splitlines():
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
                         'z_top10', 'frames_scored', 'frames_sampled'])
        for item in sorted(ok, key=lambda i: i['id']):
            s = file_statistics(item['samples'])
            writer.writerow(['efficientnet_b4', item['id'], item['group'], item['label'], item['method'],
                             s['z_first'], s['z_mean'], s['z_max'], s['z_top10'], len(item['samples']), item['frames_sampled']])
    provenance = {'efficientnet_b4': {'model_version': model_version, 'checkpoint': checkpoint,
                                      'errors_excluded': status['error'], 'abstained_no_face': status['abstain']}}
    kb.write_json(Path(run)/'provenance.json', provenance)
    abstain_by_label = Counter(i['label'] for i in latest.values() if i['status'] == 'abstain')
    summary = {'protocol_version': PROTOCOL_VERSION, 'plan_fingerprint': planned['fingerprint'],
               'status': dict(status), 'abstained_by_label': dict(abstain_by_label),
               'errors': [{'id': i['id'], 'error': i['error']} for i in latest.values() if i['status'] == 'error']}
    kb.write_json(Path(run)/'summary.json', summary)
    print(json.dumps(summary, indent=1)[:2000], flush=True)
    return summary
