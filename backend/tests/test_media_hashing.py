import hashlib
from pathlib import Path

import pytest

from deeptrace import media


def test_sha256_file_matches_whole_file_digest(tmp_path):
    payload = bytes(range(256)) * 5000  # 1.28 MB: spans several small chunks and a partial tail
    target = tmp_path / "clip.bin"
    target.write_bytes(payload)
    assert media.sha256_file(target, chunk_bytes=4096) == hashlib.sha256(payload).hexdigest()
    assert media.sha256_file(target) == hashlib.sha256(payload).hexdigest()


def test_sha256_file_of_empty_file(tmp_path):
    target = tmp_path / "empty.bin"
    target.write_bytes(b"")
    assert media.sha256_file(target) == hashlib.sha256(b"").hexdigest()


def test_sha256_file_never_reads_more_than_one_chunk(tmp_path, monkeypatch):
    target = tmp_path / "clip.bin"
    target.write_bytes(b"x" * 100_000)
    reads = []
    real_open = Path.open

    class Tracking:
        def __init__(self, handle):
            self.handle = handle

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            self.handle.close()

        def read(self, size=-1):
            reads.append(size)
            return self.handle.read(size)

    monkeypatch.setattr(Path, "open", lambda self, *a, **kw: Tracking(real_open(self, *a, **kw)))
    media.sha256_file(target, chunk_bytes=8192)
    assert reads and all(0 < size <= 8192 for size in reads)


def test_extract_metadata_hash_is_streamed(tmp_path, monkeypatch):
    payload = b"\x00" * 10_000
    target = tmp_path / "clip.mp4"
    target.write_bytes(payload)
    monkeypatch.setattr(Path, "read_bytes", lambda self: (_ for _ in ()).throw(AssertionError("whole-file read")))
    metadata = media.extract_metadata(target, "clip.mp4", "video/mp4", str(tmp_path / "missing-ffprobe"))
    assert metadata.sha256 == hashlib.sha256(payload).hexdigest()
    assert metadata.size_bytes == len(payload)


@pytest.mark.parametrize("chunk_bytes", [0, -1, -4096, 1.5, "4096", None, True])
def test_sha256_file_rejects_invalid_chunk_size(tmp_path, chunk_bytes):
    # 0 would silently return the empty-file digest; a negative size would read the whole file.
    target = tmp_path / "clip.bin"
    target.write_bytes(b"not empty")
    with pytest.raises(ValueError, match="chunk_bytes"):
        media.sha256_file(target, chunk_bytes=chunk_bytes)


def test_sha256_file_single_byte_chunks(tmp_path):
    payload = b"abc" * 10
    target = tmp_path / "clip.bin"
    target.write_bytes(payload)
    assert media.sha256_file(target, chunk_bytes=1) == hashlib.sha256(payload).hexdigest()
