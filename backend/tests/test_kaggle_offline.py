"""Offline Kaggle asset installation, exercised against a fake assets dataset."""
import hashlib
import io
import json
import tarfile

import pytest
from experiments import kaggle_offline as ko


def make_assets(root, revision='abc123'):
    (root/'blobs').mkdir(parents=True)
    (root/'models/demo').mkdir(parents=True)
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w') as archive:
        data = b'print("upstream")\n'
        info = tarfile.TarInfo('demo/run.py')
        info.size = len(data)
        archive.addfile(info, io.BytesIO(data))
        link = tarfile.TarInfo('demo/matlab/CQCC')  # upstream repos can carry symlinks we do not need
        link.type, link.linkname = tarfile.SYMTYPE, '../elsewhere'
        archive.addfile(link)
    (root/f'blobs/vendor-demo-{revision}.tar.bin').write_bytes(buffer.getvalue())
    (root/'models/demo/weights.pt').write_bytes(b'weights')
    manifest = {p.relative_to(root).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
                for p in root.rglob('*') if p.is_file()}
    (root/'asset-manifest.json').write_text(json.dumps(manifest))
    return root


def test_install_places_verified_sources_and_checkpoints_with_revision(tmp_path, monkeypatch):
    assets = make_assets(tmp_path/'input/deeptrace-calibration-assets')
    monkeypatch.setattr(ko, 'find_assets', lambda root='/kaggle/input': assets)
    runtime = tmp_path/'runtime'
    ko.install(runtime, ['demo'], ['demo/weights.pt'])
    assert (runtime/'backend/vendor/demo/run.py').read_text() == 'print("upstream")\n'
    assert (runtime/'backend/vendor/demo/.deeptrace-revision').read_text().strip() == 'abc123'
    assert (runtime/'backend/models/demo/weights.pt').read_bytes() == b'weights'
    assert not (runtime/'backend/vendor/demo/matlab/CQCC').exists()
    ko.install(runtime, ['demo'], ['demo/weights.pt'])  # idempotent


def test_install_rejects_tampered_or_missing_assets(tmp_path, monkeypatch):
    assets = make_assets(tmp_path/'input/deeptrace-calibration-assets')
    monkeypatch.setattr(ko, 'find_assets', lambda root='/kaggle/input': assets)
    (assets/'models/demo/weights.pt').write_bytes(b'changed')
    with pytest.raises(RuntimeError, match='hash mismatch'):
        ko.install(tmp_path/'runtime', ['demo'], ['demo/weights.pt'])
    (assets/'models/demo/weights.pt').unlink()
    with pytest.raises(RuntimeError, match='missing'):
        ko.resolve(assets)


def test_find_assets_requires_exactly_one_manifest(tmp_path):
    with pytest.raises(RuntimeError, match='Attach'):
        ko.find_assets(tmp_path)
    make_assets(tmp_path/'deeptrace-calibration-assets')
    assert ko.find_assets(tmp_path) == tmp_path/'deeptrace-calibration-assets'
