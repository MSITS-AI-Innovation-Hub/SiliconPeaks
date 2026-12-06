"""Forensic evidence panel: non-AI file and signal facts that support human review.

Every check is independent and returns facts, findings (leads, never verdicts) and limitations. Nothing
here produces a score or is combined with detector results. The module only runs command-line tools
(ffprobe, ExifTool, ffmpeg, the c2pa probe) as subprocesses with a timeout, or small pure-Python/numpy
code; no model code runs in the API process. A missing tool gives ``unavailable``, a timeout or crash
gives ``error``, and no failure here ever fails ``/v1/analyze``. Nothing is sent to any external
service. See docs/forensics.md.
"""
from __future__ import annotations

import io
import json
import logging
import math
import re
import subprocess
import sys
import tempfile
import wave
import zipfile
from dataclasses import dataclass, field
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from time import perf_counter
from typing import Any, Callable

from deeptrace.schemas import ForensicCheck, ForensicFinding, MediaMetadata

logger = logging.getLogger("deeptrace.forensics")

VERSION = "forensics-v1"
INTERPRETATION_NOTE = ("These forensic facts support human review. None of them alone establishes that media is "
    "genuine or manipulated. Metadata and file structure can be stripped or edited.")
REFERENCE_DIR = Path(__file__).resolve().parents[1] / "forensics_reference"
C2PA_PROBE = Path(__file__).with_name("c2pa_probe.py")
AI_SOURCE_TYPES = ("trainedAlgorithmicMedia", "compositeWithTrainedAlgorithmicMedia")
# Signer trust is reported separately: no trust list is configured, so an untrusted signer is expected.
TRUST_CODES = {"signingCredential.untrusted"}

TITLES = {
    "provenance": "Provenance (Content Credentials)",
    "file_facts": "File facts",
    "structure": "File structure",
    "integrity": "Integrity (chain of custody)",
    "audio_continuity": "Audio continuity",
}


class ToolUnavailable(Exception):
    """The command-line tool is not installed."""


class NoAudioStream(Exception):
    """The media has no audio stream."""


def run_tool(args: list[str], timeout: float) -> str:
    """Run a tool without a shell. Missing tool -> ToolUnavailable; timeout/crash raise as usual."""
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=timeout, check=True).stdout
    except FileNotFoundError as exc:
        raise ToolUnavailable(args[0]) from exc


@lru_cache(maxsize=16)
def tool_version(tool: str, flag: str) -> str:
    try:
        output = subprocess.run([tool, flag], capture_output=True, text=True, timeout=10).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return "version unknown"
    first = output.splitlines()[0] if output else "version unknown"
    match = re.search(r"version (\S+)", first)
    return match.group(1) if match else first[:40]


def _check(check_id: str, status: str, tool: str, **kwargs) -> ForensicCheck:
    return ForensicCheck(check_id=check_id, title=TITLES[check_id], status=status, tool=tool, version=VERSION, **kwargs)


def _failed(check_id: str, tool: str, exc: BaseException, limitations: list[str]) -> ForensicCheck:
    if isinstance(exc, ToolUnavailable):
        return _check(check_id, "unavailable", tool, limitations=[f"{exc} is not installed.", *limitations])
    reason = "timed out" if isinstance(exc, subprocess.TimeoutExpired) else f"failed ({type(exc).__name__})"
    return _check(check_id, "error", tool, limitations=[f"The check {reason}; no facts are available.", *limitations])


# ---------------------------------------------------------------------------------------------------
# Evidence: normalised facts the inconsistency rules read. None means "unknown", which never triggers.
# ---------------------------------------------------------------------------------------------------

@dataclass
class Evidence:
    media_kind: str
    encoder: str | None = None
    editing_software: str | None = None
    create_date: datetime | None = None
    modify_date: datetime | None = None
    camera_metadata: bool | None = None  # None: no metadata tool ran
    camera_claim: str | None = None  # e.g. "Apple iPhone 15" or "Android device"
    duration: float | None = None
    frame_rate: float | None = None
    audio_sample_rate: int | None = None
    audio_channels: int | None = None
    c2pa_ai_declared: bool | None = None
    best_camera_match: float | None = None
    best_other_match: tuple[str, float] | None = None


# ---------------------------------------------------------------------------------------------------
# C1. Provenance: C2PA / Content Credentials
# ---------------------------------------------------------------------------------------------------

PROVENANCE_LIMITATIONS = ["Missing Content Credentials prove nothing: most platforms and messaging apps strip them.",
    "Signer trust was not checked against a trust list; a valid signature shows the credentials were not altered "
    "after signing, not that their claims are true."]


def c2pa_command(path: Path) -> list[str]:
    return [sys.executable, "-I", str(C2PA_PROBE), str(path)]


def check_provenance(path: Path, timeout: float, evidence: Evidence) -> ForensicCheck:
    tool = "c2pa-python"
    try:
        try:
            result = subprocess.run(c2pa_command(path), capture_output=True, text=True, timeout=timeout)
        except FileNotFoundError as exc:
            raise ToolUnavailable("c2pa probe") from exc
        if result.returncode == 3:
            raise ToolUnavailable("c2pa-python")
        if result.returncode != 0:
            raise subprocess.CalledProcessError(result.returncode, "c2pa probe", stderr=result.stderr)
        payload = json.loads(result.stdout)
        tool = payload.get("tool", tool)
        if payload.get("unsupported"):
            return _check("provenance", "not_applicable", tool, facts={"credentials": "unsupported_format"},
                limitations=["This file type cannot carry Content Credentials."])
        return _provenance_from_store(payload.get("store"), tool, evidence)
    except Exception as exc:  # noqa: BLE001 - a forensic failure must never fail the analysis
        return _failed("provenance", tool, exc, PROVENANCE_LIMITATIONS[:1])


def _provenance_from_store(store: dict | None, tool: str, evidence: Evidence) -> ForensicCheck:
    if not store:
        evidence.c2pa_ai_declared = False
        return _check("provenance", "measured", tool, facts={"credentials": "none"}, limitations=PROVENANCE_LIMITATIONS)
    manifest = (store.get("manifests") or {}).get(store.get("active_manifest")) or {}
    signature = manifest.get("signature_info") or {}
    generator = manifest.get("claim_generator")
    if not generator and manifest.get("claim_generator_info"):
        info = manifest["claim_generator_info"][0]
        generator = " ".join(str(info[key]) for key in ("name", "version") if info.get(key))
    actions, ai_declared = [], False
    for assertion in manifest.get("assertions") or []:
        if str(assertion.get("label", "")).startswith("c2pa.actions"):
            for action in (assertion.get("data") or {}).get("actions") or []:
                actions.append(str(action.get("action")))
                source = str(action.get("digitalSourceType") or "")
                ai_declared = ai_declared or source.rsplit("/", 1)[-1] in AI_SOURCE_TYPES
    failures = [item for item in store.get("validation_status") or [] if item.get("code") not in TRUST_CODES]
    evidence.c2pa_ai_declared = ai_declared
    findings = []
    if failures:
        findings.append(ForensicFinding(code="c2pa_signature_invalid", level="notice",
            text="Content Credentials failed validation: " + ", ".join(str(item.get("code")) for item in failures[:5]) + "."))
    return _check("provenance", "measured", tool, facts={
        "credentials": "present",
        "signature_valid": not failures,
        "signer_trusted": store.get("validation_state") == "Trusted",
        "validation_state": store.get("validation_state"),
        "issuer": signature.get("issuer"),
        "claim_generator": generator,
        "signed_time": signature.get("time"),
        "actions": ", ".join(dict.fromkeys(actions)) or None,
        "ai_source_declared": ai_declared,
    }, findings=findings, limitations=PROVENANCE_LIMITATIONS)


# ---------------------------------------------------------------------------------------------------
# C2. File facts: ffprobe + ExifTool
# ---------------------------------------------------------------------------------------------------

FILE_FACT_LIMITATIONS = ["Metadata can be stripped, rewritten or forged. It describes the file, not the events recorded.",
    "GPS coordinates are never copied into the report; only whether location metadata is present."]
DATE_KEYS = ("CreateDate", "ModifyDate", "MediaCreateDate", "TrackCreateDate", "DateTimeOriginal")
LOCATION_HINT = re.compile(r"gps|location|iso6709|coordinates", re.I)


def ffprobe_json(path: Path, ffprobe: str, timeout: float) -> dict:
    return json.loads(run_tool([ffprobe, "-v", "error", "-show_format", "-show_streams", "-print_format", "json",
        str(path)], timeout))


def exiftool_json(path: Path, exiftool: str, timeout: float) -> dict:
    data = json.loads(run_tool([exiftool, "-j", "-G1", "-a", "-n", "-api", "largefilesupport=1", str(path)], timeout))
    return data[0] if isinstance(data, list) and data else {}


def _rate(value: Any) -> float | None:
    try:
        numerator, _, denominator = str(value).partition("/")
        result = float(numerator) / float(denominator or 1)
        return round(result, 3) if math.isfinite(result) and result > 0 else None
    except (TypeError, ValueError, ZeroDivisionError):
        return None


def _number(value: Any, kind=float):
    try:
        result = kind(float(value))
        return result if math.isfinite(result) else None
    except (TypeError, ValueError):
        return None


def _exif(data: dict, suffix: str) -> Any:
    """First ExifTool value whose tag name (after the -G1 group) is ``suffix``."""
    for key, value in data.items():
        if key.split(":")[-1] == suffix and value not in (None, ""):
            return value
    return None


def _parse_date(value: Any) -> datetime | None:
    text = str(value or "").strip()
    if not text or text.startswith("0000"):
        return None
    for fmt in ("%Y:%m:%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S"):
        try:
            return datetime.strptime(text[:19], fmt)
        except ValueError:
            continue
    return None


def check_file_facts(path: Path, ffprobe: str, exiftool: str, timeout: float, evidence: Evidence) -> ForensicCheck:
    tools, facts, limitations = [], {}, list(FILE_FACT_LIMITATIONS)
    probe = exif = None
    for name, runner, flag in (("ffprobe", lambda: ffprobe_json(path, ffprobe, timeout), "-version"),
                               ("exiftool", lambda: exiftool_json(path, exiftool, timeout), "-ver")):
        try:
            result = runner()
            tools.append(f"{name} {tool_version(ffprobe if name == 'ffprobe' else exiftool, flag)}")
            if name == "ffprobe":
                probe = result
            else:
                exif = result
        except ToolUnavailable:
            tools.append(f"{name} not installed")
            limitations.insert(0, f"{name} is not installed; its facts are missing.")
        except Exception as exc:  # noqa: BLE001
            tools.append(f"{name} failed")
            limitations.insert(0, f"{name} {'timed out' if isinstance(exc, subprocess.TimeoutExpired) else 'failed'}; its facts are missing.")
    tool = "; ".join(tools)
    if probe is None and exif is None:
        status = "unavailable" if all(item.endswith("not installed") for item in tools) else "error"
        return _check("file_facts", status, tool, limitations=limitations)

    gps_present = False
    if probe is not None:
        fmt = probe.get("format") or {}
        tags = fmt.get("tags") or {}
        streams = probe.get("streams") or []
        video = next((s for s in streams if s.get("codec_type") == "video"), None)
        audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
        facts.update({
            "container": fmt.get("format_name"), "major_brand": tags.get("major_brand"),
            "compatible_brands": tags.get("compatible_brands"), "encoder": tags.get("encoder"),
            "duration_seconds": _number(fmt.get("duration")), "bit_rate": _number(fmt.get("bit_rate"), int),
            "video_streams": sum(1 for s in streams if s.get("codec_type") == "video"),
            "audio_streams": sum(1 for s in streams if s.get("codec_type") == "audio"),
            "handler_names": ", ".join(dict.fromkeys(str((s.get("tags") or {}).get("handler_name"))
                for s in streams if (s.get("tags") or {}).get("handler_name"))) or None,
        })
        still = evidence.media_kind == "image"
        if still:
            # ffprobe reads a still as a one-frame "video" with a nominal rate and length; neither means anything.
            for key in ("duration_seconds", "bit_rate", "video_streams", "audio_streams", "handler_names"):
                facts.pop(key, None)
        if video:
            facts.update({"image_codec" if still else "video_codec": video.get("codec_name"),
                **({} if still else {"video_profile": video.get("profile")}),
                "resolution": f"{video.get('width')}x{video.get('height')}" if video.get("width") else None,
                **({"pixel_format": video.get("pix_fmt")} if still else
                   {"frame_rate": _rate(video.get("avg_frame_rate")) or _rate(video.get("r_frame_rate"))})})
        if audio:
            facts.update({"audio_codec": audio.get("codec_name"), "audio_profile": audio.get("profile"),
                "audio_sample_rate": _number(audio.get("sample_rate"), int), "audio_channels": _number(audio.get("channels"), int)})
        device_keys = {}
        for key, value in tags.items():
            if LOCATION_HINT.search(key):
                gps_present = True
            elif key.startswith(("com.apple.quicktime.", "com.android.")):
                device_keys[key] = str(value)[:120]
        facts.update(device_keys)
        evidence.encoder = tags.get("encoder") or None
        evidence.duration = facts.get("duration_seconds")
        evidence.frame_rate = facts.get("frame_rate")
        evidence.audio_sample_rate = facts.get("audio_sample_rate")
        evidence.audio_channels = facts.get("audio_channels")
        apple = {key: value for key, value in device_keys.items() if key.startswith("com.apple.quicktime.")}
        android = any(key.startswith("com.android.") for key in device_keys)
    else:
        apple, android = {}, False

    make = model = None
    if exif is not None:
        make, model = _exif(exif, "Make"), _exif(exif, "Model")
        software = _exif(exif, "CreatorTool") or _exif(exif, "Software")
        compressors = list(dict.fromkeys(str(value) for key, value in exif.items()
            if key.split(":")[-1] == "CompressorName" and value))
        facts.update({"make": make, "model": model, "creator_tool": software,
            "compressor_names": ", ".join(compressors) or None})
        dates = {}
        if evidence.media_kind == "image":
            facts.update({"orientation": _exif(exif, "Orientation"), "lens_model": _exif(exif, "LensModel")})
        for suffix in DATE_KEYS:
            value = _exif(exif, suffix)
            if value is not None:
                facts[suffix.lower()] = str(value)
                dates[suffix] = _parse_date(value)
        gps_present = gps_present or any("gps" in key.lower() or LOCATION_HINT.search(key.split(":")[-1])
            for key in exif)
        evidence.editing_software = str(software) if software else None
        evidence.create_date, evidence.modify_date = dates.get("CreateDate"), dates.get("ModifyDate")
    make = make or apple.get("com.apple.quicktime.make")
    model = model or apple.get("com.apple.quicktime.model")
    evidence.camera_metadata = bool(make or model or apple or android)
    if make or model:
        evidence.camera_claim = " ".join(str(item) for item in (make, model) if item)
    elif android:
        evidence.camera_claim = "Android device"
    facts["camera_metadata_present"] = evidence.camera_metadata
    facts["gps_present"] = gps_present
    return _check("file_facts", "measured", tool, facts={k: v for k, v in facts.items() if v is not None},
        limitations=limitations)


# ---------------------------------------------------------------------------------------------------
# C3. ISO BMFF (MP4/MOV) structure fingerprint and reference matcher
# ---------------------------------------------------------------------------------------------------

CONTAINER_BOXES = {"moov", "trak", "mdia", "minf", "stbl", "udta", "edts", "meta", "ilst"}
MAX_DEPTH = 8
MAX_BOXES = 4000
MAX_PAYLOAD_READ = 64 * 1024  # small boxes we parse (ftyp, hdlr, stsd, keys); never mdat
MATCH_FLOOR = 0.6
STRUCTURE_LIMITATIONS = ["Re-encoding by any platform overwrites structure; similarity is a lead, not identification."]
BOX_TYPE = re.compile(rb"^[\x20-\x7e\xa9]{4}$")


class MalformedBoxes(ValueError):
    pass


@dataclass
class BoxWalk:
    top_level: list[str] = field(default_factory=list)
    paths: set[str] = field(default_factory=set)
    major_brand: str | None = None
    compatible_brands: list[str] = field(default_factory=list)
    handler_names: list[str] = field(default_factory=list)
    compressor_names: list[str] = field(default_factory=list)
    metadata_keys: set[str] = field(default_factory=set)
    boxes: int = 0
    warnings: list[str] = field(default_factory=list)


def _text(data: bytes) -> str:
    return data.split(b"\x00", 1)[0].decode("utf-8", "replace").strip()


def walk_boxes(path: Path, *, max_depth: int = MAX_DEPTH, max_boxes: int = MAX_BOXES) -> BoxWalk:
    """Walk ISO BMFF boxes by seeking; payloads are only read for small descriptive boxes."""
    walk = BoxWalk()
    size = path.stat().st_size
    with path.open("rb") as stream:
        _walk_level(stream, 0, size, (), walk, max_depth, max_boxes)
    if not walk.top_level:
        raise MalformedBoxes("No ISO BMFF boxes found")
    return walk


def _walk_level(stream, start: int, end: int, parents: tuple[str, ...], walk: BoxWalk, max_depth: int, max_boxes: int) -> None:
    offset = start
    while offset + 8 <= end:
        if walk.boxes >= max_boxes:
            if "box_limit" not in walk.warnings:
                walk.warnings.append("box_limit")
            return
        stream.seek(offset)
        header = stream.read(8)
        if len(header) < 8:
            walk.warnings.append("truncated")
            return
        box_size, box_type = int.from_bytes(header[:4], "big"), header[4:]
        if not BOX_TYPE.match(box_type):
            walk.warnings.append("malformed_box_type")
            return
        name = box_type.decode("latin-1")
        header_size = 8
        if box_size == 1:
            large = stream.read(8)
            if len(large) < 8:
                walk.warnings.append("truncated")
                return
            box_size, header_size = int.from_bytes(large, "big"), 16
        elif box_size == 0:
            box_size = end - offset  # extends to the end of the enclosing box / file
        if box_size < header_size:
            walk.warnings.append("malformed_box_size")
            return
        box_end = offset + box_size
        if box_end > end:
            walk.warnings.append("truncated")
            box_end = end
        walk.boxes += 1
        box_path = "/".join((*parents, name))
        walk.paths.add(box_path)
        if not parents:
            walk.top_level.append(name)
        payload_start = offset + header_size
        if name in {"ftyp", "hdlr", "stsd", "keys"} or (parents and parents[-1] in {"udta", "ilst"}):
            _describe(stream, name, parents, payload_start, box_end, walk)
        if name in CONTAINER_BOXES:
            if len(parents) + 1 >= max_depth:
                if "depth_limit" not in walk.warnings:
                    walk.warnings.append("depth_limit")
            else:
                child_start = payload_start
                if name == "meta":
                    # ISO meta is a full box (4 bytes version/flags); QuickTime meta is not. Skip the
                    # 4 bytes unless a child box header (hdlr) starts right away.
                    stream.seek(payload_start)
                    peek = stream.read(8)
                    if peek[4:8] != b"hdlr":
                        child_start += 4
                _walk_level(stream, child_start, box_end, (*parents, name), walk, max_depth, max_boxes)
        offset = box_end


def _describe(stream, name: str, parents: tuple[str, ...], start: int, end: int, walk: BoxWalk) -> None:
    stream.seek(start)
    data = stream.read(min(end - start, MAX_PAYLOAD_READ))
    if name == "ftyp" and not parents and len(data) >= 8:
        walk.major_brand = data[:4].decode("latin-1").strip()
        walk.compatible_brands = [data[i:i + 4].decode("latin-1").strip() for i in range(8, len(data) - 3, 4)]
    elif name == "hdlr" and len(data) > 24:
        handler = _text(data[24:])
        if handler and handler[0] < " " and len(handler) > 1:  # QuickTime stores a Pascal string
            handler = handler[1:]
        if handler:
            walk.handler_names.append(handler)
    elif name == "stsd" and len(data) >= 16:
        entry = data[8:]  # version/flags + entry count, then the first sample entry box
        if len(entry) >= 8 + 42 + 32 and entry[4:8] in {b"avc1", b"avc3", b"hvc1", b"hev1", b"mp4v", b"av01", b"vp09", b"apcn", b"apch", b"jpeg"}:
            raw = entry[50:82]
            length = min(raw[0], 31)
            compressor = raw[1:1 + length].decode("utf-8", "replace").strip()
            if compressor:
                walk.compressor_names.append(compressor)
    elif name == "keys" and len(data) >= 8:
        count, position = int.from_bytes(data[4:8], "big"), 8
        for _ in range(min(count, 256)):
            if position + 8 > len(data):
                break
            key_size = int.from_bytes(data[position:position + 4], "big")
            if key_size < 8 or position + key_size > len(data):
                break
            walk.metadata_keys.add(data[position + 8:position + key_size].decode("utf-8", "replace"))
            position += key_size
    elif parents and parents[-1] in {"udta", "ilst"}:
        walk.metadata_keys.add(name)  # e.g. ©too, ©xyz: the key name only, never the value


def fingerprint(walk: BoxWalk) -> dict:
    return {"version": 1, "top_level": walk.top_level, "major_brand": walk.major_brand,
        "compatible_brands": walk.compatible_brands, "paths": sorted(walk.paths),
        "handler_names": sorted(set(walk.handler_names)), "compressor_names": sorted(set(walk.compressor_names)),
        "metadata_keys": sorted(walk.metadata_keys)}


def features(print_: dict) -> set[str]:
    top = print_.get("top_level") or []
    items = {"top:" + ",".join(top)}
    if "moov" in top and "mdat" in top:
        items.add("moov_before_mdat" if top.index("moov") < top.index("mdat") else "mdat_before_moov")
    if print_.get("major_brand"):
        items.add("brand:" + print_["major_brand"])
    items.update("compat:" + brand for brand in print_.get("compatible_brands") or [])
    items.update("path:" + item for item in print_.get("paths") or [])
    items.update("handler:" + item for item in print_.get("handler_names") or [])
    items.update("compressor:" + item for item in print_.get("compressor_names") or [])
    items.update("key:" + item for item in print_.get("metadata_keys") or [])
    return items


def jaccard(left: set[str], right: set[str]) -> float:
    return len(left & right) / len(left | right) if left | right else 0.0


def load_references(directory: Path = REFERENCE_DIR) -> list[dict]:
    references = []
    for file in sorted(directory.glob("*.json")) if directory.is_dir() else []:
        try:
            item = json.loads(file.read_text())
            if isinstance(item.get("fingerprint"), dict) and item.get("label"):
                references.append(item)
        except (OSError, ValueError):
            logger.warning("Skipping unreadable forensic reference %s", file.name)
    return references


def match_references(print_: dict, references: list[dict], floor: float = MATCH_FLOOR, limit: int = 3) -> list[tuple[dict, float]]:
    mine = features(print_)
    scored = [(item, round(jaccard(mine, features(item["fingerprint"])), 3)) for item in references]
    return sorted([pair for pair in scored if pair[1] >= floor], key=lambda pair: -pair[1])[:limit]


def check_structure(path: Path, metadata: MediaMetadata, evidence: Evidence, references: list[dict] | None = None) -> ForensicCheck:
    tool = "DeepTrace ISO BMFF box walker"
    container = (metadata.container or "").lower()
    if not ({"mov", "mp4", "m4a", "3gp", "3g2", "mj2"} & set(re.split(r"[,.]", container)) or path.suffix.lower() in {".mp4", ".mov", ".m4a"}):
        return _check("structure", "not_applicable", tool, limitations=["Only MP4/MOV (ISO BMFF) files have this structure."])
    try:
        walk = walk_boxes(path)
    except Exception as exc:  # noqa: BLE001
        return _failed("structure", tool, exc, STRUCTURE_LIMITATIONS)
    print_ = fingerprint(walk)
    references = load_references() if references is None else references
    matches = match_references(print_, references)
    camera = [score for item, score in matches if item.get("origin") == "camera"]
    other = [(item["label"], score) for item, score in matches if item.get("origin") != "camera"]
    evidence.best_camera_match = max(camera) if camera else None
    evidence.best_other_match = other[0] if other else None
    facts: dict[str, Any] = {"top_level_boxes": ",".join(walk.top_level), "major_brand": walk.major_brand,
        "compatible_brands": ", ".join(walk.compatible_brands) or None,
        "layout": "moov before mdat (faststart/web export)" if "moov_before_mdat" in features(print_)
            else "mdat before moov (camera/recorder style)" if "mdat_before_moov" in features(print_) else None,
        "handler_names": ", ".join(print_["handler_names"]) or None,
        "compressor_names": ", ".join(print_["compressor_names"]) or None,
        "metadata_key_names": ", ".join(print_["metadata_keys"][:40]) or None,
        "boxes_read": walk.boxes, "references_compared": len(references)}
    for index, (item, score) in enumerate(matches, 1):
        facts[f"match_{index}"] = f"structure consistent with: {item['label']} (overlap {score:.2f})"
    limitations = list(STRUCTURE_LIMITATIONS)
    if not references:
        limitations.append("No reference fingerprints are installed (backend/forensics_reference).")
    elif not matches:
        limitations.append(f"No reference matched above an overlap of {MATCH_FLOOR}.")
    if walk.warnings:
        limitations.append("The box walk stopped early: " + ", ".join(sorted(set(walk.warnings))) + ".")
    return _check("structure", "measured", tool, facts={k: v for k, v in facts.items() if v is not None},
        limitations=limitations)


# ---------------------------------------------------------------------------------------------------
# C4. Integrity: the SHA-256 the upload pipeline already computed (media.extract_metadata)
# ---------------------------------------------------------------------------------------------------

def check_integrity(metadata: MediaMetadata) -> ForensicCheck:
    return _check("integrity", "measured", "DeepTrace upload pipeline (SHA-256 at receipt)",
        facts={"sha256": metadata.sha256, "size_bytes": metadata.size_bytes},
        limitations=["SHA-256 identifies the received bytes only. It does not establish provenance or custody "
            "before upload."])


# ---------------------------------------------------------------------------------------------------
# C5. Audio continuity (model-free): abrupt changes in the background noise floor
# ---------------------------------------------------------------------------------------------------

FRAME_SECONDS = 0.05      # RMS frame length
WINDOW_SECONDS = 1.0      # noise-floor window
FLOOR_PERCENTILE = 10     # the noise floor is this percentile of frame levels within a window
FLOOR_JUMP_DB = 10.0      # report a window whose floor differs from the previous window's by at least this
SILENCE_DB = -100.0       # levels are clamped here so digital silence does not produce absurd jumps
MAX_AUDIO_SECONDS = 1800  # analyse at most the first 30 minutes
MAX_CHANGES = 20
AUDIO_LIMITATIONS = ["Abrupt changes also occur in genuine recordings (movement, cuts in broadcast edits). "
    "Listen before drawing conclusions."]


def clock(seconds: float) -> str:
    minutes, rest = divmod(max(seconds, 0.0), 60)
    return f"{int(minutes)}:{rest:04.1f}"


def noise_floor_changes(samples, sample_rate: int) -> tuple[list[tuple[float, float]], list[float]]:
    """Return (changes as (time_seconds, delta_db), per-window floors in dBFS)."""
    import numpy as np
    frame = int(sample_rate * FRAME_SECONDS)
    per_window = int(round(WINDOW_SECONDS / FRAME_SECONDS))
    count = len(samples) // frame
    if count < per_window * 2:
        return [], []
    frames = np.asarray(samples[:count * frame], dtype=np.float64).reshape(count, frame)
    rms = np.sqrt(np.mean(frames ** 2, axis=1))
    levels = np.maximum(20 * np.log10(np.maximum(rms, 1e-12)), SILENCE_DB)
    windows = len(levels) // per_window
    floors = [float(np.percentile(levels[i * per_window:(i + 1) * per_window], FLOOR_PERCENTILE)) for i in range(windows)]
    changes = [(i * WINDOW_SECONDS, round(floors[i] - floors[i - 1], 1)) for i in range(1, windows)
        if abs(floors[i] - floors[i - 1]) >= FLOOR_JUMP_DB]
    return changes, floors


def read_wav(path: Path):
    """16-bit PCM WAV -> (mono float samples in [-1, 1], sample rate)."""
    import numpy as np
    with wave.open(str(path), "rb") as source:
        if source.getsampwidth() != 2:
            raise ValueError("Expected 16-bit PCM")
        rate, channels = source.getframerate(), source.getnchannels()
        raw = source.readframes(min(source.getnframes(), rate * MAX_AUDIO_SECONDS))
    samples = np.frombuffer(raw, dtype="<i2").astype(np.float64) / 32768.0
    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1)
    return samples, rate


def decode_audio(path: Path, ffmpeg: str, target: Path, timeout: float) -> Path | None:
    """Decode to 16 kHz mono PCM, as video preparation does. None when there is no audio stream."""
    result = subprocess.run([ffmpeg, "-nostdin", "-v", "error", "-i", str(path), "-vn", "-ac", "1", "-ar", "16000",
        "-c:a", "pcm_s16le", "-y", str(target)], capture_output=True, text=True, timeout=timeout)
    return target if result.returncode == 0 and target.exists() and target.stat().st_size > 44 else None


def check_audio_continuity(path: Path, metadata: MediaMetadata, audio_wav: Path | None, ffmpeg: str, timeout: float) -> ForensicCheck:
    tool = f"numpy noise-floor analysis (ffmpeg {tool_version(ffmpeg, '-version')} decode)"
    has_audio = metadata.media_kind == "audio" or any(codec.startswith("audio:") for codec in metadata.codecs)
    if not has_audio and audio_wav is None:
        return _check("audio_continuity", "not_applicable", tool, limitations=["No audio track."])
    try:
        with tempfile.TemporaryDirectory(prefix="deeptrace-forensics-") as work:
            source = audio_wav
            if source is None:
                try:
                    source = decode_audio(path, ffmpeg, Path(work) / "audio.wav", timeout)
                except FileNotFoundError as exc:
                    raise ToolUnavailable("ffmpeg") from exc
                if source is None:
                    return _check("audio_continuity", "not_applicable", tool, limitations=["No decodable audio track."])
            samples, rate = read_wav(source)
        changes, floors = noise_floor_changes(samples, rate)
    except Exception as exc:  # noqa: BLE001
        return _failed("audio_continuity", tool, exc, AUDIO_LIMITATIONS)
    if not floors:
        return _check("audio_continuity", "measured", tool, facts={"analyzed_seconds": round(len(samples) / rate, 2),
            "windows": 0}, limitations=["The recording is too short (under 2 s) to compare noise-floor windows.", *AUDIO_LIMITATIONS])
    findings = [ForensicFinding(code="noise_floor_change", level="notice",
        text=f"Background level changes abruptly at {clock(time)} ({delta:+.1f} dB).", time_seconds=round(time, 3)) for time, delta in changes[:MAX_CHANGES]]
    limitations = list(AUDIO_LIMITATIONS)
    if len(changes) > MAX_CHANGES:
        limitations.insert(0, f"Only the first {MAX_CHANGES} of {len(changes)} changes are listed.")
    return _check("audio_continuity", "measured", tool, facts={
        "analyzed_seconds": round(len(samples) / rate, 2), "sample_rate_hz": rate, "windows": len(floors),
        "frame_ms": int(FRAME_SECONDS * 1000), "window_seconds": WINDOW_SECONDS, "floor_percentile": FLOOR_PERCENTILE,
        "change_threshold_db": FLOOR_JUMP_DB, "noise_floor_min_dbfs": round(min(floors), 1),
        "noise_floor_max_dbfs": round(max(floors), 1), "abrupt_changes": len(changes)},
        findings=findings, limitations=limitations)


# ---------------------------------------------------------------------------------------------------
# C7. Inconsistency rules: a declarative table. Each rule reads Evidence and returns text or None.
# Unknown (None) evidence never triggers a rule.
# ---------------------------------------------------------------------------------------------------

EDITORS = ("Premiere", "After Effects", "Final Cut", "DaVinci", "Resolve", "CapCut", "InShot", "iMovie", "VN Video",
    "KineMaster", "PowerDirector", "Filmora", "Vegas", "Media Encoder", "Shotcut", "OpenShot", "Lightworks", "Clipchamp",
    "Movavi", "LumaFusion", "Avid", "Camtasia", "Kdenlive", "HandBrake",
    # Still-image editors
    "Photoshop", "Lightroom", "GIMP", "Affinity Photo", "Pixelmator", "Snapseed", "Canva", "Picsart", "Facetune",
    "Luminar", "Capture One", "Photopea")
GENERATOR_DURATIONS = (4.0, 5.0, 6.0, 8.0, 10.0)


@dataclass(frozen=True)
class Rule:
    code: str
    check_id: str  # the panel section the finding belongs to
    condition: str  # documented condition (docs/forensics.md)
    evaluate: Callable[[Evidence], str | None]


def _editor(ev: Evidence) -> str | None:
    if not ev.editing_software:
        return None
    return next((name for name in EDITORS if name.lower() in ev.editing_software.lower()), None)


RULES: tuple[Rule, ...] = (
    Rule("reencoded_ffmpeg", "file_facts", "encoder tag starts with Lavf or Lavc",
        lambda ev: f"Written by FFmpeg-based software (encoder {ev.encoder}). The file was likely re-encoded."
            if ev.encoder and ev.encoder.startswith(("Lavf", "Lavc")) else None),
    Rule("edit_software_tag", "file_facts", "CreatorTool/Software names a known editor",
        lambda ev: f"Metadata names editing software: {_editor(ev)}." if _editor(ev) else None),
    Rule("date_order", "file_facts", "ModifyDate is earlier than CreateDate",
        lambda ev: "Modification date precedes creation date."
            if ev.create_date and ev.modify_date and ev.modify_date < ev.create_date else None),
    Rule("origin_mismatch", "structure", "camera metadata present, but a non-camera reference matches the structure better",
        lambda ev: f"Metadata claims {ev.camera_claim}, but the file structure matches {ev.best_other_match[0]} better."
            if ev.camera_claim and ev.best_other_match
            and ev.best_other_match[1] > (ev.best_camera_match or 0.0) else None),
    Rule("no_camera_metadata", "file_facts", "video or image with no Make/Model/device keys",
        lambda ev: "No camera or device metadata (common after messaging or social media, and in generated media)."
            if ev.media_kind in {"video", "image"} and ev.camera_metadata is False else None),
    Rule("generator_traits", "file_facts", "duration within 0.05 s of 4/5/6/8/10 s, 24 fps, and no camera metadata",
        lambda ev: "Duration, frame rate and missing metadata are common in AI video exports. Weak hint only."
            if ev.media_kind == "video" and ev.camera_metadata is False and ev.duration is not None
            and ev.frame_rate is not None and abs(ev.frame_rate - 24) < 0.01
            and any(abs(ev.duration - value) <= 0.05 for value in GENERATOR_DURATIONS) else None),
    Rule("c2pa_ai_declared", "provenance", "a C2PA action's digitalSourceType is trainedAlgorithmicMedia or compositeWithTrainedAlgorithmicMedia",
        lambda ev: "Content Credentials declare generated or composited content." if ev.c2pa_ai_declared else None),
    Rule("audio_rate_low", "file_facts", "video with a mono audio track at 16 kHz or lower",
        lambda ev: "Low-rate mono audio in a video. Common in synthetic or heavily processed speech; also in some apps."
            if ev.media_kind == "video" and ev.audio_sample_rate is not None and ev.audio_sample_rate <= 16000
            and ev.audio_channels == 1 else None),
)


def evaluate_rules(evidence: Evidence) -> list[tuple[str, ForensicFinding]]:
    findings = []
    for rule in RULES:
        text = rule.evaluate(evidence)
        if text:
            findings.append((rule.check_id, ForensicFinding(code=rule.code, level="notice", text=text)))
    return findings


# ---------------------------------------------------------------------------------------------------
# Orchestration
# ---------------------------------------------------------------------------------------------------

def run_forensics(path: Path, metadata: MediaMetadata, *, audio_wav: Path | None, ffmpeg: str, ffprobe: str,
                  exiftool: str, timeout: float, references: list[dict] | None = None) -> tuple[list[ForensicCheck], dict[str, float]]:
    """All panel checks for one upload, in panel order, plus per-check timings. Never raises."""
    evidence = Evidence(media_kind=metadata.media_kind)
    timings: dict[str, float] = {}
    steps: list[tuple[str, Callable[[], ForensicCheck]]] = [
        ("provenance", lambda: check_provenance(path, timeout, evidence)),
        ("file_facts", lambda: check_file_facts(path, ffprobe, exiftool, timeout, evidence)),
        ("structure", lambda: check_structure(path, metadata, evidence, references)),
        ("integrity", lambda: check_integrity(metadata)),
        ("audio_continuity", lambda: check_audio_continuity(path, metadata, audio_wav, ffmpeg, timeout)),
    ]
    checks = []
    for check_id, step in steps:
        started = perf_counter()
        try:
            checks.append(step())
        except Exception as exc:  # noqa: BLE001 - defensive: each step already catches its own failures
            logger.warning("forensic check %s failed: %s", check_id, type(exc).__name__)
            checks.append(_failed(check_id, "DeepTrace", exc, []))
        timings[check_id] = perf_counter() - started
    by_id = {check.check_id: check for check in checks}
    for check_id, finding in evaluate_rules(evidence):
        target = by_id.get(check_id)
        if target is not None and target.status == "measured" and all(item.code != finding.code for item in target.findings):
            target.findings.append(finding)
    return checks, timings


# ---------------------------------------------------------------------------------------------------
# C6. On-demand artifacts for the case workspace (never sent anywhere)
# ---------------------------------------------------------------------------------------------------

KEYFRAME_LIMIT = 8
KEYFRAME_MINIMUM = 3


def has_audio_stream(path: Path, ffprobe: str, timeout: float) -> bool:
    output = run_tool([ffprobe, "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0",
        str(path)], timeout)
    return bool(output.strip())


def keyframes_zip(path: Path, ffmpeg: str, timeout: float) -> bytes:
    """Up to 8 scene-change frames (fallback: one every 5 s) as JPEGs in a ZIP."""
    with tempfile.TemporaryDirectory(prefix="deeptrace-keyframes-") as work:
        pattern = str(Path(work) / "kf_%02d.jpg")
        # -fps_mode vfr is the current spelling of the removed -vsync vfr (ffmpeg >= 5.0). yuvj420p, as in
        # media.prepare_video: recent MJPEG encoders reject limited-range YUV.
        jpeg = ["-pix_fmt", "yuvj420p", "-q:v", "2"]
        try:
            run_tool([ffmpeg, "-nostdin", "-v", "error", "-i", str(path), "-vf", "select='gt(scene,0.3)',scale=1280:-2",
                "-fps_mode", "vfr", "-frames:v", str(KEYFRAME_LIMIT), *jpeg, pattern], timeout)
        except subprocess.CalledProcessError:
            pass  # ffmpeg exits nonzero when the scene filter selects nothing; the fallback below covers it
        frames = sorted(Path(work).glob("kf_*.jpg"))
        if len(frames) < KEYFRAME_MINIMUM:
            for frame in frames:
                frame.unlink()
            run_tool([ffmpeg, "-nostdin", "-v", "error", "-i", str(path), "-vf", "fps=1/5,scale=1280:-2",
                "-frames:v", str(KEYFRAME_LIMIT), *jpeg, pattern], timeout)
            frames = sorted(Path(work).glob("kf_*.jpg"))
        if not frames:
            # Clips shorter than the sampling interval can round to zero frames (as in media.prepare_video).
            run_tool([ffmpeg, "-nostdin", "-v", "error", "-i", str(path), "-vf", "scale=1280:-2", "-frames:v", "1",
                *jpeg, pattern], timeout)
            frames = sorted(Path(work).glob("kf_*.jpg"))
        if not frames:
            raise RuntimeError("No frames could be extracted")
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_STORED) as archive:
            for frame in frames:
                archive.write(frame, frame.name)
        return buffer.getvalue()


def spectrogram_png(path: Path, ffmpeg: str, ffprobe: str, timeout: float, *, track: bool = False) -> bytes:
    """Spectrogram of the audio. ``track`` drops the axes and legend so the image spans exactly the
    recording's duration edge to edge, for drawing under a timeline."""
    if not has_audio_stream(path, ffprobe, timeout):
        raise NoAudioStream("No audio stream")
    with tempfile.TemporaryDirectory(prefix="deeptrace-spectrogram-") as work:
        target = Path(work) / "spectrogram.png"
        run_tool([ffmpeg, "-nostdin", "-v", "error", "-i", str(path), "-lavfi", "showspectrumpic=s=1600x200:legend=0" if track else "showspectrumpic=s=1600x600:legend=1",
            "-frames:v", "1", str(target)], timeout)
        return target.read_bytes()

