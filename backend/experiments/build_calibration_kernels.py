"""Build unattended, offline Kaggle kernels for detector score calibration.

Usage from the repository root:
    backend/.venv/bin/python backend/experiments/build_calibration_kernels.py {audio,face,altfreezing,itw} --kaggle-user NAME
Then: kaggle kernels push -p artifacts/calibration-kernels/<target>

Each kernel embeds only allowlisted source (no credentials, checkpoints, media or results),
attaches the private `deeptrace-calibration-assets` dataset for pinned sources/checkpoints,
needs no Internet (except targets that declare it), runs smoke then full, and writes a results ZIP without media.
"""
import argparse
import base64
import hashlib
import io
import json
from pathlib import Path
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parents[2]
COMMON = ['backend/experiments/__init__.py', 'backend/experiments/calibration_core.py',
          'backend/experiments/kaggle_offline.py', 'backend/experiments/kaggle_banner.py',
          'backend/experiments/tool_evaluation.py', 'backend/experiments/audio_calibration.py',
          'backend/scripts/inference/common.py']
INFERENCE = 'backend/scripts/inference/'
TARGETS = {
    'audio': {
        'files': [INFERENCE + n + '.py' for n in ('aasist', 'lfcc_lcnn', 'lfcc_compat', 'audio_windows', 'audio_explain')],
        'datasets': ['anishsarkar22/asvpoof-2019-dataset-la'],
        'title': 'AASIST and LFCC-LCNN calibration (ASVspoof 2019 LA dev)',
        'run': '''from experiments import audio_calibration as ac
EXPECTED_PROTOCOL_SHA256 = '2fedaebf1ba3ae1a9bb7d3ec916804ac237b4eee063a27fa92e6549f03d129c7'
SETUP = None
for RUN_SIZE in ('smoke', 'full'):
    RUN = WORK / (RUN_SIZE + '-v1')
    PLAN = ac.plan(RUN, {'smoke': 25, 'full': None}[RUN_SIZE], [], None, EXPECTED_PROTOCOL_SHA256)
    if SETUP is None:
        SETUP = ac.setup_runtime(RUNTIME, device=DEVICE, offline=True)
        print('Runtime:', SETUP, flush=True)
    ac.score(RUNTIME, RUN, PLAN, DEVICE)
    SUMMARY = ac.fit_all(RUN, PLAN)
    (RUN/'runtime.json').write_text(json.dumps(SETUP, indent=1))
    errors = {k: len(v) for k, v in SUMMARY['errors'].items()}
    print(RUN_SIZE, 'errors excluded:', errors, flush=True)
    ac.export(RUN, Path('/kaggle/working') / ('deeptrace-audio-calibration-' + RUN_SIZE + '.zip'))
    if RUN_SIZE == 'smoke' and any(errors.values()):
        raise RuntimeError('Smoke run had scoring errors; full run not started.')
''',
    },
    'face': {
        'files': ['backend/experiments/face_calibration.py',
                  *[INFERENCE + n + '.py' for n in ('efficientnetb4', 'face_coverage', 'face_pool', 'gradcam', 'face_geometry')]],
        'datasets': ['abbasaliyev/ffpp-core-c23-videos'],
        'title': 'EfficientNet-B4 calibration (FF++ c23 official validation split)',
        'run': '''from experiments import face_calibration as fc, audio_calibration as ac
SETUP = fc.setup_runtime(RUNTIME)
print('Runtime:', SETUP, flush=True)
for RUN_SIZE in ('smoke', 'full'):
    RUN = WORK / (RUN_SIZE + '-v1')
    PLAN = fc.plan(RUN, RUN_SIZE)
    fc.score(RUNTIME, RUN, PLAN, SETUP['device'], workers=4)
    SUMMARY = fc.export_csv(RUN, PLAN)
    (RUN/'runtime.json').write_text(json.dumps(SETUP, indent=1))
    ac.export(RUN, Path('/kaggle/working') / ('deeptrace-face-calibration-' + RUN_SIZE + '.zip'))
    if RUN_SIZE == 'smoke' and SUMMARY['status'].get('error'):
        raise RuntimeError('Smoke run had scoring errors; full run not started.')
''',
    },
    'altfreezing': {
        'files': ['backend/experiments/face_calibration.py', 'backend/experiments/altfreezing_eval.py',
                  INFERENCE + 'altfreezing.py'],
        'datasets': ['abbasaliyev/ffpp-core-c23-videos'],
        'assets': 'tarbipyakurel/deeptrace-altfreezing-assets',
        'title': 'AltFreezing evaluation (FF++ c23 validation for calibration, test held out)',
        'run': '''from experiments import altfreezing_eval as af, audio_calibration as ac
SETUP = af.setup_runtime(RUNTIME)
print('Runtime:', SETUP, flush=True)
for SPLIT, RUN_SIZE in (('val', 'smoke'), ('val', 'full'), ('test', 'full')):
    RUN = WORK / f'{SPLIT}-{RUN_SIZE}-v1'
    PLAN = af.plan(RUN, SPLIT, RUN_SIZE)
    af.score(RUNTIME, RUN, PLAN, SETUP['device'])
    SUMMARY = af.export_csv(RUN, PLAN)
    (RUN/'runtime.json').write_text(json.dumps(SETUP, indent=1))
    ac.export(RUN, Path('/kaggle/working') / f'deeptrace-altfreezing-{SPLIT}-{RUN_SIZE}.zip')
    if RUN_SIZE == 'smoke' and SUMMARY['status'].get('error'):
        raise RuntimeError('Smoke run had scoring errors; full runs not started.')
''',
    },
    'itw': {
        'files': ['backend/experiments/itw_eval.py', 'backend/experiments/nes2net_driver.py',
                  *[INFERENCE + n + '.py' for n in ('aasist', 'lfcc_lcnn', 'lfcc_compat', 'audio_windows', 'audio_explain',
                                                    'nes2net')]],
        'datasets': ['abdallamohamed312/in-the-wild-audio-deepfake', 'tarbipyakurel/deeptrace-nes2net-assets'],
        'internet': True,  # only for the Nes2Net Python 3.10 environment and the hash-checked XLS-R download
        'title': 'AASIST, LFCC-LCNN and Nes2Net-X on In-the-Wild (real-world audio deepfakes)',
        'run': '''from experiments import itw_eval as iw, audio_calibration as ac
SETUP = ac.setup_runtime(RUNTIME, device=DEVICE, offline=True)
NES = iw.setup_nes2net(RUNTIME)
print('Runtime:', SETUP, NES, flush=True)
for RUN_SIZE in ('smoke', 'full'):
    RUN = WORK / f'{RUN_SIZE}-v1'
    PLAN = iw.plan(RUN, RUN_SIZE)
    # Nes2Net on the second GPU in its own Python 3.8 environment while AASIST and LFCC-LCNN use the first.
    PROC = iw.start_nes2net(RUNTIME, RUN, PLAN, NES, gpu='1' if NES['gpus'] > 1 else '0')
    ac.score(RUNTIME, RUN, PLAN, DEVICE, audio_for=iw.audio_for)
    CODE = PROC.wait()
    print((RUN/'nes2net.log').read_text()[-3000:], flush=True)
    if CODE:
        raise RuntimeError(f'Nes2Net driver exited with {CODE}')
    SUMMARY = iw.export_all(RUN, PLAN)
    iw.quick_eer(RUN)
    (RUN/'runtime.json').write_text(json.dumps({**SETUP, 'nes2net': NES}, indent=1))
    ac.export(RUN, Path('/kaggle/working') / f'deeptrace-itw-{RUN_SIZE}.zip')
    if RUN_SIZE == 'smoke' and any(SUMMARY['errors'].values()):
        raise RuntimeError('Smoke run had scoring errors; full run not started.')
''',
    },
}
ASSETS_DATASET = 'tarbipyakurel/deeptrace-calibration-assets'


def sha(data):
    return hashlib.sha256(data).hexdigest()


def bundle(files):
    revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
    contents = {}
    for name in files:
        path = ROOT/name
        contents[name] = path.read_bytes() if path.exists() else b''  # experiments/__init__.py may be absent
    changed = subprocess.run(['git', 'status', '--porcelain', '--', *files], cwd=ROOT,
                             capture_output=True, text=True, check=True).stdout.split('\n')
    manifest = {'app_commit': revision, 'working_tree_changes': [line for line in changed if line.strip()],
                'files': {name: sha(raw) for name, raw in contents.items()}}
    contents['source-manifest.json'] = (json.dumps(manifest, indent=2, sort_keys=True) + '\n').encode()
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as archive:
        for name, raw in sorted(contents.items()):
            member = zipfile.ZipInfo(name, date_time=(2026, 11, 30, 0, 0, 0))
            member.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(member, raw)
    return buf.getvalue(), manifest


BOOT = '''import base64, hashlib, io, json, platform, stat, sys, zipfile
from pathlib import Path, PurePosixPath
if platform.system() == 'Darwin' or not Path('/kaggle/input').is_dir() or not Path('/kaggle/working').is_dir():
    raise RuntimeError('Run this inside hosted Kaggle.')
RUNTIME = Path('/kaggle/working/deeptrace-{target}-calibration-runtime-v1')
WORK = Path('/kaggle/working/deeptrace-{target}-calibration')
RUNTIME.mkdir(exist_ok=True)
BUNDLE_SHA256 = {sha!r}
BUNDLE_BASE64 = {b64!r}
raw = base64.b64decode(BUNDLE_BASE64, validate=True)
if hashlib.sha256(raw).hexdigest() != BUNDLE_SHA256:
    raise RuntimeError('Embedded source bundle integrity mismatch')
with zipfile.ZipFile(io.BytesIO(raw)) as archive:
    for member in archive.infolist():
        name = PurePosixPath(member.filename)
        if name.is_absolute() or '..' in name.parts or stat.S_ISLNK(member.external_attr >> 16):
            raise RuntimeError('Unsafe source archive member')
        target = RUNTIME.joinpath(*name.parts)
        data = archive.read(member)
        if target.exists() and target.read_bytes() != data:
            raise RuntimeError('Existing runtime source differs; use a clean runtime directory')
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
sys.path.insert(0, str(RUNTIME/'backend'))
from experiments import kaggle_offline as ko
DEVICE = ko.device()
print('Verified app commit:', json.loads((RUNTIME/'source-manifest.json').read_text())['app_commit'], '| device:', DEVICE)
'''

CLEANUP = '''import shutil
for name in ('backend/vendor', 'backend/models'):
    shutil.rmtree(RUNTIME/name, ignore_errors=True)
print('Done. Results ZIPs are in /kaggle/working.')
'''


def build(target, user, out=None):
    spec = TARGETS[target]
    out = Path(out or ROOT/'artifacts/calibration-kernels'/target).resolve()
    out.mkdir(parents=True, exist_ok=True)
    payload, manifest = bundle(COMMON + spec['files'])
    boot = BOOT.format(target=target, sha=sha(payload), b64=base64.b64encode(payload).decode())
    assets = spec.get('assets', ASSETS_DATASET)
    intro = (f"# DeepTrace — {spec['title']}\n\nUnattended, offline calibration scoring. Attaches the private "
             f"`{assets}` dataset for hash-pinned sources and checkpoints. Runs smoke, then the full "
             "selection, and saves a results ZIP of per-file log-odds (no media, no checkpoints). Calibration "
             "is fitted locally from that ZIP with `experiments/fit_calibration.py`.\n")
    cells = []
    for i, (kind, text) in enumerate([('markdown', intro), ('code', boot), ('code', spec['run']), ('code', CLEANUP)]):
        cell = {'cell_type': kind, 'id': f'deeptrace-{target}-calibration-{i}', 'metadata': {},
                'source': text.splitlines(keepends=True)}
        if kind == 'code':
            compile(text, f'cell-{i}', 'exec')
            cell.update(execution_count=None, outputs=[])
        cells.append(cell)
    notebook = {'nbformat': 4, 'nbformat_minor': 5, 'cells': cells, 'metadata': {
        'kernelspec': {'display_name': 'Python 3', 'language': 'python', 'name': 'python3'},
        'language_info': {'name': 'python', 'version': '3.13'}}}
    path = out/f'deeptrace-{target}-calibration.ipynb'
    path.write_text(json.dumps(notebook, indent=1) + '\n')
    metadata = {'id': f'{user}/deeptrace-{target}-calibration', 'title': f'deeptrace-{target}-calibration',
                'code_file': path.name, 'language': 'python', 'kernel_type': 'notebook', 'is_private': True,
                'enable_gpu': True, 'enable_internet': bool(spec.get('internet')),
                'dataset_sources': [*spec['datasets'], assets], 'competition_sources': [], 'kernel_sources': []}
    (out/'kernel-metadata.json').write_text(json.dumps(metadata, indent=2) + '\n')
    receipt = {'notebook': str(path), 'notebook_sha256': sha(path.read_bytes()), 'bundle_sha256': sha(payload),
               'source_manifest': manifest}
    (out/'build-receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
    print(json.dumps({k: v for k, v in receipt.items() if k != 'source_manifest'}, indent=2))
    return path


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('target', choices=sorted(TARGETS))
    parser.add_argument('--kaggle-user', required=True)
    parser.add_argument('--out', type=Path)
    args = parser.parse_args()
    build(args.target, args.kaggle_user, args.out)
