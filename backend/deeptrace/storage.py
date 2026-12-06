"""Media storage. Local disk is the development default; S3 is the durable deployment store.

A stored media key is either a local path (local backend, and every record written before S3
was enabled) or an ``s3://bucket/key`` URI. Reads dispatch on the key, not on the current
setting, so switching backends never breaks existing cases.

With S3, the bucket holds the record copy. Local disk keeps a disposable cache under
``<report_media_dir>/s3-cache`` because detectors, playback and the case assistant read files.
Deleting the cache is safe; files are downloaded again on the next read.
"""

import shutil
from pathlib import Path
from typing import Protocol
from uuid import uuid4

from deeptrace.config import settings

S3_PREFIX = "s3://"


class ObjectStore(Protocol):
    def put_file(self, key: str, source: Path) -> str: ...

    def resolve(self, key: str) -> Path: ...

    def delete(self, key: str) -> None: ...


class LocalObjectStore:
    """Stores files under ``report_media_dir``. Keys it returns are full local paths."""

    def __init__(self, root: Path | None = None):
        self.root = root or settings.report_media_dir

    def put_file(self, key: str, source: Path) -> str:
        target = self.root / key
        root = self.root.resolve()
        if target.resolve() == root or not target.resolve().is_relative_to(root):
            raise ValueError(f"Media key escapes the storage root: {key!r}")
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        return str(target)

    def resolve(self, key: str) -> Path:
        path = Path(key)
        return path if path.is_absolute() or path.is_file() else self.root / key

    def delete(self, key: str) -> None:
        self.resolve(key).unlink(missing_ok=True)


class S3ObjectStore:
    """S3-backed store. boto3 is imported only when S3 is used. AWS errors surface as OSError."""

    def __init__(self, bucket: str, prefix: str = "deeptrace", cache_dir: Path | None = None):
        self.bucket = bucket
        self.prefix = prefix.strip("/")
        self.cache_dir = cache_dir or settings.report_media_dir / "s3-cache"

    def put_file(self, key: str, source: Path) -> str:
        object_key = f"{self.prefix}/media/{key}" if self.prefix else f"media/{key}"
        try:
            _s3_client().upload_file(str(source), self.bucket, object_key)
        except Exception as exc:  # botocore errors are not importable without boto3
            raise OSError(f"S3 upload failed: {type(exc).__name__}") from exc
        uri = f"{S3_PREFIX}{self.bucket}/{object_key}"
        cached = self._cache_path(uri)
        cached.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, cached)
        return uri

    def resolve(self, key: str) -> Path:
        cached = self._cache_path(key)
        if cached.is_file():
            return cached
        bucket, object_key = parse_s3_uri(key)
        cached.parent.mkdir(parents=True, exist_ok=True)
        partial = cached.with_name(f".{cached.name}.{uuid4().hex}.part")
        try:
            _s3_client().download_file(bucket, object_key, str(partial))
            partial.replace(cached)
        except Exception as exc:
            partial.unlink(missing_ok=True)
            raise OSError(f"S3 download failed: {type(exc).__name__}") from exc
        return cached

    def delete(self, key: str) -> None:
        bucket, object_key = parse_s3_uri(key)
        try:
            _s3_client().delete_object(Bucket=bucket, Key=object_key)
        except Exception as exc:
            raise OSError(f"S3 delete failed: {type(exc).__name__}") from exc
        finally:
            self._cache_path(key).unlink(missing_ok=True)

    def _cache_path(self, key: str) -> Path:
        bucket, object_key = parse_s3_uri(key)
        parts = [part for part in object_key.split("/") if part not in ("", ".", "..")]
        return self.cache_dir.joinpath(bucket, *parts)


def parse_s3_uri(key: str) -> tuple[str, str]:
    if not key.startswith(S3_PREFIX) or "/" not in key[len(S3_PREFIX):]:
        raise ValueError("Not an S3 media key")
    bucket, object_key = key[len(S3_PREFIX):].split("/", 1)
    if not bucket or not object_key:
        raise ValueError("Not an S3 media key")
    return bucket, object_key


def _s3_client():
    import boto3
    region = settings.aws_region
    return boto3.client("s3", region_name=region) if region else boto3.client("s3")


def get_store() -> ObjectStore:
    """Store for new uploads, chosen by ``DEEPTRACE_STORAGE_BACKEND``."""
    if settings.storage_backend == "s3":
        if not settings.s3_bucket:
            raise RuntimeError("DEEPTRACE_S3_BUCKET is required when storage backend is s3")
        return S3ObjectStore(settings.s3_bucket, settings.s3_prefix)
    return LocalObjectStore()


def store_for(key: str) -> ObjectStore:
    """Store that owns an existing key, whatever the current backend setting is."""
    if key.startswith(S3_PREFIX):
        bucket, _ = parse_s3_uri(key)
        return S3ObjectStore(bucket, settings.s3_prefix)
    return LocalObjectStore()


def persist_media(report_id: str, source: Path, filename: str, owner_id: str | None = None) -> str:
    """Save an uploaded recording; returns the key to store in the report and workflow records.

    ``owner_id`` is the uploader's ``users.id`` (a UUID, never the username, so object keys carry
    no personal identifiers). When given, media is grouped as ``<owner_id>/<report_id>/<file>``.
    """
    parts = [part for part in (owner_id, report_id) if part]
    return get_store().put_file("/".join([*parts, storage_filename(filename)]), source)


FALLBACK_MEDIA_NAME = "upload"
# Most filesystems cap one path component at 255 bytes. The S3 cache downloads to
# ``.<name>.<32 hex>.part`` (39 extra bytes), so stored names stay well below that.
MAX_STORAGE_NAME_BYTES = 200
MAX_KEPT_SUFFIX_BYTES = 16


def storage_filename(filename: str | None) -> str:
    """Single safe path component for a client-supplied upload name.

    Keeps the base name (``Path(name).name``) and drops control characters (a NUL byte would make
    the copy raise). Names that are empty or are ``.``/``..`` after that would resolve to the
    report directory or its parent, so they become ``upload``. Names longer than
    ``MAX_STORAGE_NAME_BYTES`` (UTF-8) are shortened, keeping a short extension such as ``.mp4``.
    Ordinary names are unchanged.
    """
    name = "".join(ch for ch in Path(filename or "").name if ch >= " " and ch != "\x7f")
    if name.strip() in ("", ".", ".."):
        return FALLBACK_MEDIA_NAME
    return _limit_name_bytes(name)


def _limit_name_bytes(name: str) -> str:
    if len(name.encode("utf-8")) <= MAX_STORAGE_NAME_BYTES:
        return name
    suffix = Path(name).suffix
    if len(suffix.encode("utf-8")) > MAX_KEPT_SUFFIX_BYTES:
        suffix = ""
    stem = name[: len(name) - len(suffix)] if suffix else name
    budget = MAX_STORAGE_NAME_BYTES - len(suffix.encode("utf-8"))
    # Cut on a byte budget without splitting a multi-byte character.
    stem = stem.encode("utf-8")[:budget].decode("utf-8", "ignore").rstrip()
    return f"{stem}{suffix}" if stem.strip(" .") else f"{FALLBACK_MEDIA_NAME}{suffix}"


def resolve_media(key: str | None) -> Path | None:
    """Local readable path for a stored key, downloading from S3 if needed; None when unavailable."""
    if not key:
        return None
    try:
        path = store_for(key).resolve(key)
    except (OSError, ValueError):
        return None
    return path if path.is_file() else None


def delete_media(key: str | None) -> None:
    if key:
        store_for(key).delete(key)


def s3_uri(key: str | None) -> str | None:
    return key if key and key.startswith(S3_PREFIX) else None
