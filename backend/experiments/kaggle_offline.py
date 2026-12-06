"""Offline setup for calibration kernels on Kaggle accounts without Internet access.

Assets come from the private dataset `deeptrace-calibration-assets` (built from this
checkout): `blobs/` holds `git archive` tarballs of pinned upstream sources and source
packages (suffixed `.bin` so Kaggle does not unpack them), `models/` the hash-pinned
checkpoints, and `asset-manifest.json` maps each relative path to its SHA-256. Every file is
verified before use; nothing is downloaded.
"""
from __future__ import annotations

import hashlib
import importlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

ASSET_SLUG = 'deeptrace-calibration-assets'


def _digest(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def _safe_extract(archive, destination):
    destination = Path(destination).resolve()
    """Extract regular files and directories only; links and special members are skipped and returned."""
    with tarfile.open(archive) as stream:
        members, skipped = [], []
        for member in stream.getmembers():
            target = (destination/member.name).resolve()
            if destination not in target.parents and target != destination:
                raise RuntimeError('Unsafe archive member: ' + member.name)
            (members if member.isfile() or member.isdir() else skipped).append(member)
        stream.extractall(destination, members=members, filter='data')
    if skipped:
        print(f'{Path(archive).name}: skipped {len(skipped)} non-regular members, e.g. {skipped[0].name}', flush=True)
    return [m.name for m in skipped]


def find_assets(root='/kaggle/input'):
    manifests = sorted(Path(root).rglob('asset-manifest.json'))
    manifests = [m for m in manifests if ASSET_SLUG in str(m)] or manifests
    if len(manifests) != 1:
        raise RuntimeError(f'Attach the private {ASSET_SLUG} dataset (found {len(manifests)} manifests)')
    return manifests[0].parent


def resolve(assets):
    """Map every manifest entry to a verified file. Archives carry a `.bin` suffix so Kaggle keeps them byte-for-byte."""
    assets = Path(assets)
    manifest = json.loads((assets/'asset-manifest.json').read_text())
    resolved = {}
    for rel, sha in manifest.items():
        path = assets/rel
        if not path.is_file():
            raise RuntimeError('Asset missing from the attached dataset: ' + rel)
        if _digest(path) != sha:
            raise RuntimeError('Asset hash mismatch: ' + rel)
        resolved[rel] = path
    return resolved


def install(runtime, wanted_repos, wanted_models):
    """Place verified sources/checkpoints at the app's relative paths under RUNTIME/backend."""
    backend = Path(runtime).resolve()/'backend'
    files = resolve(find_assets())
    for name in wanted_repos:
        archives = [rel for rel in files if rel.startswith(f'blobs/vendor-{name}-') and rel.endswith('.tar.bin')]
        if len(archives) != 1:
            raise RuntimeError('Source archive missing: ' + name)
        revision = archives[0][len(f'blobs/vendor-{name}-'):-len('.tar.bin')]
        target = backend/'vendor'/name
        if not (target/'.deeptrace-revision').is_file():
            target.parent.mkdir(parents=True, exist_ok=True)
            _safe_extract(files[archives[0]], target.parent)
            (target/'.deeptrace-revision').write_text(revision + '\n')
        if (target/'.deeptrace-revision').read_text().strip() != revision:
            raise RuntimeError('Existing vendor source has a different revision: ' + name)
    for rel in wanted_models:
        source = files['models/' + rel]
        target = backend/'models'/rel
        target.parent.mkdir(parents=True, exist_ok=True)
        if not target.exists() or _digest(target) != _digest(source):
            shutil.copyfile(source, target)
    return files


def ensure_package(files, archive_rel, module, version=None, build_isolation=True):
    """Install a bundled source package only when the module is missing or the wrong version."""
    try:
        found = importlib.import_module(module)
        if version is None or getattr(found, '__version__', None) == version:
            return getattr(found, '__version__', 'present')
    except ImportError:
        pass
    staged = Path(tempfile.mkdtemp())/Path(archive_rel).name.removesuffix('.bin')
    shutil.copyfile(files[archive_rel], staged)
    command = [sys.executable, '-m', 'pip', 'install', '--no-index', '--no-deps', str(staged)]
    if not build_isolation:
        command.insert(4, '--no-build-isolation')
    subprocess.run(command, check=True)
    probe = f'import {module}; print(getattr({module}, "__version__", "present"))'
    return subprocess.check_output([sys.executable, '-c', probe], text=True).strip()


def versions(modules):
    out = {}
    for name in modules:
        probe = f'import {name}; print(getattr({name}, "__version__", "present"))'
        result = subprocess.run([sys.executable, '-c', probe], capture_output=True, text=True)
        out[name] = result.stdout.strip() if result.returncode == 0 else 'missing'
    return out


def device():
    probe = subprocess.run([sys.executable, '-c', 'import torch; print(torch.cuda.is_available())'],
                           capture_output=True, text=True)
    return 'cuda' if probe.stdout.strip() == 'True' else 'cpu'
