"""Forensic evidence panel: tools, rules, box walker, matcher, audio continuity and artifact endpoints.

No network, no checkpoints. Command-line tools are replaced by small fake scripts; tests that need
real media generate it with ffmpeg and are skipped when ffmpeg is not installed.
"""
import io
import json
import shutil
import subprocess
import sys
import wave
import zipfile
from datetime import datetime
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from deeptrace import api, forensics
from deeptrace.config import settings
from deeptrace.main import app
from deeptrace.schemas import MediaMetadata

ROOT = Path(__file__).resolve().parents[1]
client = TestClient(app)
needs_ffmpeg = pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="ffmpeg required")
VIDEO = MediaMetadata(filename="clip.mp4", media_kind="video", content_type="video/mp4", size_bytes=10,
    sha256="a" * 64, container="mov,mp4,m4a,3gp,3g2,mj2", codecs=["video:h264", "audio:aac"])
AUDIO = MediaMetadata(filename="voice.wav", media_kind="audio", content_type="audio/wav", size_bytes=10,
    sha256="b" * 64, container="wav", codecs=["audio:pcm_s16le"])


def fake_tool(tmp_path: Path, name: str, body: str) -> str:
    """An executable Python script standing in for a command-line tool."""
    script = tmp_path / name
    script.write_text(f"#!{sys.executable}\nimport json, sys, time\n{body}\n")
    script.chmod(0o755)
    return str(script)


def ffmpeg(*args):
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", *args], check=True, capture_output=True)


@pytest.fixture
def mp4s(tmp_path):
    default, faststart = tmp_path / "default.mp4", tmp_path / "faststart.mp4"
    source = ["-f", "lavfi", "-i", "testsrc=d=1:s=160x120:r=25", "-f", "lavfi", "-i", "sine=d=1:sample_rate=48000",
        "-c:v", "libx264", "-c:a", "aac", "-shortest", "-metadata", "title=fixture", "-metadata", "comment=test"]
    ffmpeg(*source, str(default))
    ffmpeg(*source, "-movflags", "+faststart", str(faststart))
    return default, faststart


# --------------------------------------------------------------------------------------------------
# C1 provenance
# --------------------------------------------------------------------------------------------------

def probe(monkeypatch, tmp_path, body):
    monkeypatch.setattr(forensics, "c2pa_command", lambda path: [fake_tool(tmp_path, "c2pa_probe", body), str(path)])


STORE = {"active_manifest": "m1", "validation_state": "Valid",
    "validation_status": [{"code": "signingCredential.untrusted"}],
    "manifests": {"m1": {"claim_generator_info": [{"name": "Generator", "version": "2.0"}],
        "signature_info": {"issuer": "Example Org", "time": "2026-01-02T03:04:05Z"},
        "assertions": [{"label": "c2pa.actions.v2", "data": {"actions": [{"action": "c2pa.created",
            "digitalSourceType": "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"}]}}]}}}


def test_provenance_reads_credentials_and_flags_declared_ai(monkeypatch, tmp_path):
    probe(monkeypatch, tmp_path, f"print(json.dumps({{'tool': 'c2pa-python 0.39.0', 'store': {STORE!r}}}))")
    evidence = forensics.Evidence(media_kind="video")
    check = forensics.check_provenance(tmp_path / "x.mp4", 5, evidence)
    assert check.status == "measured" and check.tool == "c2pa-python 0.39.0"
    assert check.facts["credentials"] == "present"
    assert check.facts["signature_valid"] is True  # untrusted signer is reported separately
    assert check.facts["signer_trusted"] is False
    assert check.facts["issuer"] == "Example Org" and check.facts["claim_generator"] == "Generator 2.0"
    assert check.facts["actions"] == "c2pa.created"
    assert evidence.c2pa_ai_declared is True
    assert any("strip them" in line for line in check.limitations)


def test_provenance_reports_validation_failures(monkeypatch, tmp_path):
    store = {**STORE, "validation_status": [{"code": "assertion.dataHash.mismatch"}]}
    probe(monkeypatch, tmp_path, f"print(json.dumps({{'tool': 't', 'store': {store!r}}}))")
    check = forensics.check_provenance(tmp_path / "x.mp4", 5, forensics.Evidence(media_kind="video"))
    assert check.facts["signature_valid"] is False
    assert [item.code for item in check.findings] == ["c2pa_signature_invalid"]


@pytest.mark.parametrize("body,status", [
    ("print(json.dumps({'tool': 't', 'store': None}))", "measured"),
    ("print(json.dumps({'tool': 't', 'unsupported': True}))", "not_applicable"),
    ("sys.exit(3)", "unavailable"),
    ("sys.exit(1)", "error"),
    ("time.sleep(5)", "error"),
])
def test_provenance_statuses(monkeypatch, tmp_path, body, status):
    probe(monkeypatch, tmp_path, body)
    check = forensics.check_provenance(tmp_path / "x.mp4", 1, forensics.Evidence(media_kind="video"))
    assert check.status == status
    if "'store': None" in body:
        assert check.facts == {"credentials": "none"}


def test_real_c2pa_probe_reads_a_signed_file(tmp_path):
    """End to end with the real c2pa-python probe and a throwaway signing certificate."""
    c2pa = pytest.importorskip("c2pa")
    if not shutil.which("ffmpeg"):
        pytest.skip("ffmpeg required")
    import datetime as dt
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
    source = tmp_path / "plain.mp4"
    ffmpeg("-f", "lavfi", "-i", "testsrc=d=1:s=160x120", "-c:v", "libx264", str(source))
    now = dt.datetime.now(dt.timezone.utc)
    ca_key, key = ec.generate_private_key(ec.SECP256R1()), ec.generate_private_key(ec.SECP256R1())
    ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Test CA")])
    usage = dict(content_commitment=False, key_encipherment=False, data_encipherment=False, key_agreement=False,
        encipher_only=False, decipher_only=False)
    ca = (x509.CertificateBuilder().subject_name(ca_name).issuer_name(ca_name).public_key(ca_key.public_key())
        .serial_number(x509.random_serial_number()).not_valid_before(now - dt.timedelta(days=1))
        .not_valid_after(now + dt.timedelta(days=2)).add_extension(x509.BasicConstraints(ca=True, path_length=None), True)
        .add_extension(x509.KeyUsage(digital_signature=False, key_cert_sign=True, crl_sign=True, **usage), True)
        .sign(ca_key, hashes.SHA256()))
    leaf = (x509.CertificateBuilder().subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Signer"),
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Test Org")])).issuer_name(ca_name)
        .public_key(key.public_key()).serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(days=1)).not_valid_after(now + dt.timedelta(days=2))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), True)
        .add_extension(x509.KeyUsage(digital_signature=True, key_cert_sign=False, crl_sign=False, **usage), True)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.EMAIL_PROTECTION]), False)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), False)
        .sign(ca_key, hashes.SHA256()))
    signer = c2pa.Signer.from_info(c2pa.C2paSignerInfo(alg=b"es256",
        sign_cert=leaf.public_bytes(serialization.Encoding.PEM) + ca.public_bytes(serialization.Encoding.PEM),
        private_key=key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption()), ta_url=None))
    manifest = {"claim_generator_info": [{"name": "deeptrace-test", "version": "1"}], "assertions": [
        {"label": "c2pa.actions", "data": {"actions": [{"action": "c2pa.created",
            "digitalSourceType": "http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia"}]}}]}
    signed = tmp_path / "signed.mp4"
    with c2pa.Builder(manifest) as builder, source.open("rb") as src, signed.open("w+b") as dst:
        builder.sign(signer, "video/mp4", src, dst)
    evidence = forensics.Evidence(media_kind="video")
    check = forensics.check_provenance(signed, 30, evidence)
    assert check.status == "measured", check.limitations
    assert check.facts["credentials"] == "present" and check.facts["issuer"] == "Test Org"
    assert check.facts["signature_valid"] is True and evidence.c2pa_ai_declared is True
    plain = forensics.check_provenance(source, 30, forensics.Evidence(media_kind="video"))
    assert plain.facts == {"credentials": "none"}


# --------------------------------------------------------------------------------------------------
# C2 file facts
# --------------------------------------------------------------------------------------------------

FFPROBE_OUT = {"format": {"format_name": "mov,mp4,m4a,3gp,3g2,mj2", "duration": "5.02", "bit_rate": "800000",
    "tags": {"major_brand": "isom", "encoder": "Lavf60.16.100", "com.apple.quicktime.make": "Apple",
             "com.apple.quicktime.model": "iPhone 15", "com.apple.quicktime.location.ISO6709": "+48.8584+002.2945/"}},
    "streams": [{"codec_type": "video", "codec_name": "h264", "profile": "High", "width": 1920, "height": 1080,
                 "avg_frame_rate": "24/1", "tags": {"handler_name": "VideoHandler"}},
                {"codec_type": "audio", "codec_name": "aac", "sample_rate": "16000", "channels": 1,
                 "tags": {"handler_name": "SoundHandler"}}]}
EXIF_OUT = [{"SourceFile": "x", "QuickTime:CreateDate": "2024:05:02 10:00:00", "QuickTime:ModifyDate": "2024:05:01 09:00:00",
    "Track1:CompressorName": "Lavc libx264", "XMP-xmp:CreatorTool": "CapCut 12.1",
    "Keys:GPSCoordinates": "48.8584 2.2945 35", "UserData:GPSCoordinates": "48.8584, 2.2945"}]


def file_tools(tmp_path, ffprobe_body=None, exif_body=None):
    ffprobe = fake_tool(tmp_path, "ffprobe", ffprobe_body or
        f"print('ffprobe version 6.1') if '-version' in sys.argv else print(json.dumps({FFPROBE_OUT!r}))")
    exiftool = fake_tool(tmp_path, "exiftool", exif_body or
        f"print('13.10') if '-ver' in sys.argv else print(json.dumps({EXIF_OUT!r}))")
    return ffprobe, exiftool


def test_file_facts_merge_ffprobe_and_exiftool_without_gps_coordinates(tmp_path):
    forensics.tool_version.cache_clear()
    ffprobe, exiftool = file_tools(tmp_path)
    evidence = forensics.Evidence(media_kind="video")
    check = forensics.check_file_facts(tmp_path / "x.mp4", ffprobe, exiftool, 5, evidence)
    assert check.status == "measured"
    assert check.tool == "ffprobe 6.1; exiftool 13.10"
    facts = check.facts
    assert facts["encoder"] == "Lavf60.16.100" and facts["video_codec"] == "h264" and facts["frame_rate"] == 24
    assert facts["audio_sample_rate"] == 16000 and facts["audio_channels"] == 1
    assert facts["handler_names"] == "VideoHandler, SoundHandler"
    assert facts["creator_tool"] == "CapCut 12.1" and facts["compressor_names"] == "Lavc libx264"
    assert facts["com.apple.quicktime.model"] == "iPhone 15"
    assert facts["gps_present"] is True
    serialized = check.model_dump_json()
    for fragment in ("48.8584", "2.2945", "ISO6709", "GPSCoordinates"):
        assert fragment not in serialized
    assert evidence.camera_claim == "Apple iPhone 15" and evidence.editing_software == "CapCut 12.1"
    assert evidence.modify_date < evidence.create_date


def test_file_facts_for_a_still_image_drop_timeline_fields(tmp_path):
    forensics.tool_version.cache_clear()
    still = {"format": {"format_name": "png_pipe", "duration": "0.04", "tags": {}},
        "streams": [{"codec_type": "video", "codec_name": "png", "width": 640, "height": 480, "pix_fmt": "rgb24",
            "avg_frame_rate": "25/1"}]}
    exif = {"IFD0:Software": "Adobe Photoshop 25.0", "ExifIFD:DateTimeOriginal": "2026:01:02 10:00:00", "IFD0:Orientation": 6}
    ffprobe, exiftool = file_tools(tmp_path,
        f"print('ffprobe version 6.1') if '-version' in sys.argv else print(json.dumps({still!r}))",
        f"print('13.10') if '-ver' in sys.argv else print(json.dumps([{exif!r}]))")
    evidence = forensics.Evidence(media_kind="image")
    check = forensics.check_file_facts(tmp_path / "x.png", ffprobe, exiftool, 5, evidence)
    facts = check.facts
    assert facts["image_codec"] == "png" and facts["resolution"] == "640x480" and facts["pixel_format"] == "rgb24"
    for key in ("frame_rate", "duration_seconds", "video_codec", "audio_streams"):
        assert key not in facts
    assert facts["datetimeoriginal"] == "2026:01:02 10:00:00" and facts["orientation"] == 6
    assert evidence.duration is None and evidence.frame_rate is None
    codes = {finding.code for _, finding in forensics.evaluate_rules(evidence)}
    assert {"no_camera_metadata", "edit_software_tag"} <= codes


def test_file_facts_degrade_when_one_tool_is_missing(tmp_path):
    ffprobe, _ = file_tools(tmp_path)
    check = forensics.check_file_facts(tmp_path / "x.mp4", ffprobe, str(tmp_path / "missing-exiftool"), 5,
        forensics.Evidence(media_kind="video"))
    assert check.status == "measured" and "exiftool not installed" in check.tool
    assert any("exiftool is not installed" in line for line in check.limitations)


def test_file_facts_unavailable_without_tools_and_error_on_timeout(tmp_path):
    missing = forensics.check_file_facts(tmp_path / "x.mp4", str(tmp_path / "nope1"), str(tmp_path / "nope2"), 5,
        forensics.Evidence(media_kind="video"))
    assert missing.status == "unavailable"
    slow = fake_tool(tmp_path, "slow", "time.sleep(5)")
    timed_out = forensics.check_file_facts(tmp_path / "x.mp4", slow, slow, 1, forensics.Evidence(media_kind="video"))
    assert timed_out.status == "error"
    assert any("timed out" in line for line in timed_out.limitations)


# --------------------------------------------------------------------------------------------------
# C7 rules: one positive, one negative and one "missing field" case each
# --------------------------------------------------------------------------------------------------

def ev(**kwargs):
    return forensics.Evidence(media_kind=kwargs.pop("media_kind", "video"), **kwargs)


CAMERA_FREE_GENERATOR = dict(camera_metadata=False, duration=5.02, frame_rate=24.0)
RULE_CASES = {
    "reencoded_ffmpeg": (ev(encoder="Lavf60.16.100"), ev(encoder="Apple AVFoundation"), ev()),
    "edit_software_tag": (ev(editing_software="CapCut 12.1"), ev(editing_software="17.4.1"), ev()),
    "date_order": (ev(create_date=datetime(2024, 5, 2), modify_date=datetime(2024, 5, 1)),
                   ev(create_date=datetime(2024, 5, 1), modify_date=datetime(2024, 5, 2)),
                   ev(modify_date=datetime(2024, 5, 1))),
    "origin_mismatch": (ev(camera_claim="Apple iPhone 15", best_other_match=("Web export", .9), best_camera_match=.7),
                        ev(camera_claim="Apple iPhone 15", best_other_match=("Web export", .7), best_camera_match=.9),
                        ev(best_other_match=("Web export", .9))),
    "no_camera_metadata": (ev(camera_metadata=False), ev(camera_metadata=True), ev()),
    "generator_traits": (ev(**CAMERA_FREE_GENERATOR), ev(**{**CAMERA_FREE_GENERATOR, "duration": 7.0}),
                         ev(duration=5.0, frame_rate=24.0)),
    "c2pa_ai_declared": (ev(c2pa_ai_declared=True), ev(c2pa_ai_declared=False), ev()),
    "audio_rate_low": (ev(audio_sample_rate=16000, audio_channels=1), ev(audio_sample_rate=48000, audio_channels=1),
                       ev(audio_channels=1)),
}


@pytest.mark.parametrize("code", list(RULE_CASES))
def test_each_rule_triggers_only_on_its_condition(code):
    positive, negative, missing = RULE_CASES[code]
    codes = lambda evidence: [finding.code for _, finding in forensics.evaluate_rules(evidence)]
    assert code in codes(positive)
    assert code not in codes(negative)
    assert code not in codes(missing)


def test_rule_table_covers_every_rule_and_findings_are_never_flags():
    assert {rule.code for rule in forensics.RULES} == set(RULE_CASES)
    everything = ev(encoder="Lavf", editing_software="Premiere Pro", camera_metadata=False, duration=4.0,
        frame_rate=24.0, c2pa_ai_declared=True, audio_sample_rate=8000, audio_channels=1)
    assert {finding.level for _, finding in forensics.evaluate_rules(everything)} == {"notice"}


def test_unknown_evidence_triggers_nothing():
    assert forensics.evaluate_rules(forensics.Evidence(media_kind="video")) == []
    assert forensics.evaluate_rules(forensics.Evidence(media_kind="audio", camera_metadata=False)) == []


# --------------------------------------------------------------------------------------------------
# C3 box walker, fingerprint and matcher
# --------------------------------------------------------------------------------------------------

def box(kind: bytes, payload: bytes = b"") -> bytes:
    return (8 + len(payload)).to_bytes(4, "big") + kind + payload


@needs_ffmpeg
def test_box_walker_reads_layout_brands_and_paths(mp4s):
    default, faststart = (forensics.walk_boxes(path) for path in mp4s)
    assert default.top_level.index("mdat") < default.top_level.index("moov")
    assert faststart.top_level.index("moov") < faststart.top_level.index("mdat")
    assert default.major_brand == "isom" and "mp41" in default.compatible_brands
    assert "moov/trak/mdia/minf/stbl/stsd" in default.paths
    assert {"VideoHandler", "SoundHandler"} <= set(default.handler_names)
    assert any("libx264" in name for name in default.compressor_names)
    assert not default.warnings


def test_box_walker_handles_size_zero_and_large_size(tmp_path):
    large = (1).to_bytes(4, "big") + b"free" + (16 + 4).to_bytes(8, "big") + b"abcd"
    file = tmp_path / "boxes.mp4"
    file.write_bytes(box(b"ftyp", b"isom\x00\x00\x02\x00isommp41") + large + (0).to_bytes(4, "big") + b"mdat" + b"x" * 100)
    walk = forensics.walk_boxes(file)
    assert walk.top_level == ["ftyp", "free", "mdat"]
    assert walk.major_brand == "isom" and walk.compatible_brands == ["isom", "mp41"]
    assert not walk.warnings


def test_box_walker_never_reads_mdat_payloads(tmp_path, monkeypatch):
    file = tmp_path / "big.mp4"
    file.write_bytes(box(b"ftyp", b"isom\x00\x00\x00\x00") + box(b"mdat", b"\x00" * 2_000_000) + box(b"moov", box(b"mvhd", b"\x00" * 100)))
    reads = []
    real_open = Path.open

    def tracking_open(self, *args, **kwargs):
        handle = real_open(self, *args, **kwargs)
        original = handle.read
        handle.read = lambda size=-1: reads.append(size) or original(size)
        return handle
    monkeypatch.setattr(Path, "open", tracking_open)
    walk = forensics.walk_boxes(file)
    assert walk.top_level == ["ftyp", "mdat", "moov"]
    assert max(reads) < 100_000 and -1 not in reads


@pytest.mark.parametrize("content,warning", [
    (box(b"ftyp", b"isom\x00\x00\x00\x00") + (500).to_bytes(4, "big") + b"moov" + b"\x00" * 20, "truncated"),
    (box(b"ftyp", b"isom\x00\x00\x00\x00") + (4).to_bytes(4, "big") + b"free", "malformed_box_size"),
    (box(b"ftyp", b"isom\x00\x00\x00\x00") + b"\x00\x00\x00\x10\x01\x02\x03\x04" + b"\x00" * 8, "malformed_box_type"),
    (box(b"ftyp", b"isom\x00\x00\x00\x00") + b"\x00\x00\x00", None),
])
def test_box_walker_survives_malformed_input(tmp_path, content, warning):
    file = tmp_path / "bad.mp4"
    file.write_bytes(content)
    walk = forensics.walk_boxes(file)
    assert walk.top_level[0] == "ftyp"
    if warning:
        assert warning in walk.warnings


def test_box_walker_rejects_non_bmff_and_enforces_caps(tmp_path):
    junk = tmp_path / "junk.mp4"
    junk.write_bytes(b"\xff" * 64)
    with pytest.raises(forensics.MalformedBoxes):
        forensics.walk_boxes(junk)
    nested = box(b"mvhd")
    for kind in (b"udta", b"edts", b"stbl", b"minf", b"mdia", b"trak", b"moov"):
        nested = box(kind, nested)
    deep = tmp_path / "deep.mp4"
    deep.write_bytes(nested)
    assert "depth_limit" in forensics.walk_boxes(deep, max_depth=3).warnings
    many = tmp_path / "many.mp4"
    many.write_bytes(b"".join(box(b"free") for _ in range(50)))
    walk = forensics.walk_boxes(many, max_boxes=10)
    assert walk.boxes == 10 and "box_limit" in walk.warnings


@needs_ffmpeg
def test_matcher_ranks_the_matching_reference_first(mp4s):
    references = forensics.load_references(ROOT / "forensics_reference")
    assert {item["label"] for item in references} >= {"FFmpeg libx264/AAC (default layout)", "FFmpeg libx264/AAC (faststart)"}
    for path, expected in zip(mp4s, ("default layout", "faststart")):
        matches = forensics.match_references(forensics.fingerprint(forensics.walk_boxes(path)), references)
        assert expected in matches[0][0]["label"]
        assert all(score >= forensics.MATCH_FLOOR for _, score in matches)


def test_matcher_omits_references_below_the_floor():
    print_ = {"top_level": ["ftyp", "moov", "mdat"], "major_brand": "qt", "paths": ["ftyp", "moov", "mdat"]}
    other = {"label": "Other", "fingerprint": {"top_level": ["ftyp", "mdat"], "major_brand": "isom", "paths": ["ftyp", "mdat", "free"]}}
    same = {"label": "Same", "fingerprint": dict(print_)}
    matches = forensics.match_references(print_, [other, same])
    assert [item["label"] for item, _ in matches] == ["Same"]


@needs_ffmpeg
def test_structure_check_reports_matches_and_not_applicable(mp4s, tmp_path):
    check = forensics.check_structure(mp4s[1], VIDEO, forensics.Evidence(media_kind="video"))
    assert check.status == "measured" and "faststart" in check.facts["layout"]
    assert check.facts["match_1"].startswith("structure consistent with: FFmpeg libx264/AAC (faststart)")
    assert any("lead, not identification" in line for line in check.limitations)
    assert forensics.check_structure(tmp_path / "a.wav", AUDIO, forensics.Evidence(media_kind="audio")).status == "not_applicable"


@needs_ffmpeg
def test_fingerprint_cli_writes_valid_json(mp4s, tmp_path):
    out = tmp_path / "ref.json"
    subprocess.run([sys.executable, str(ROOT / "scripts/forensics/fingerprint.py"), str(mp4s[0]), "--label", "Test",
        "--origin", "encoder", "--created-by", "tester", "--out", str(out)], check=True, capture_output=True)
    record = json.loads(out.read_text())
    assert record["label"] == "Test" and record["origin"] == "encoder" and record["created_by"] == "tester"
    assert record["fingerprint"]["top_level"][0] == "ftyp"
    assert "fixture" not in out.read_text()  # metadata values (the title tag) are never recorded


# --------------------------------------------------------------------------------------------------
# C5 audio continuity
# --------------------------------------------------------------------------------------------------

def write_wav(path, samples, rate=16000):
    with wave.open(path if hasattr(path, "write") else str(path), "wb") as target:
        target.setnchannels(1)
        target.setsampwidth(2)
        target.setframerate(rate)
        target.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())


def test_audio_continuity_finds_a_noise_floor_step(tmp_path):
    rng = np.random.default_rng(0)
    samples = rng.normal(0, 0.002, 16000 * 8)
    samples[16000 * 3:] *= 10 ** (15 / 20)  # +15 dB from 3.0 s
    write_wav(tmp_path / "step.wav", samples)
    check = forensics.check_audio_continuity(tmp_path / "x.mp4", VIDEO, tmp_path / "step.wav", "ffmpeg", 5)
    assert check.status == "measured" and check.facts["abrupt_changes"] == 1
    assert check.findings[0].text.startswith("Background level changes abruptly at 0:03.0 (+")
    assert check.findings[0].time_seconds == pytest.approx(3.0, abs=1.0)
    delta = float(check.findings[0].text.split("(")[1].split(" dB")[0])
    assert 13 <= delta <= 17
    assert any("Listen before drawing conclusions" in line for line in check.limitations)


def test_audio_continuity_is_quiet_on_steady_noise(tmp_path):
    write_wav(tmp_path / "steady.wav", np.random.default_rng(1).normal(0, 0.01, 16000 * 8))
    check = forensics.check_audio_continuity(tmp_path / "x.mp4", VIDEO, tmp_path / "steady.wav", "ffmpeg", 5)
    assert check.status == "measured" and check.findings == [] and check.facts["windows"] == 8


def test_audio_continuity_not_applicable_without_audio(tmp_path):
    silent_video = VIDEO.model_copy(update={"codecs": ["video:h264"]})
    assert forensics.check_audio_continuity(tmp_path / "x.mp4", silent_video, None, "ffmpeg", 5).status == "not_applicable"


@needs_ffmpeg
def test_audio_continuity_decodes_audio_uploads(tmp_path):
    source = tmp_path / "voice.m4a"
    ffmpeg("-f", "lavfi", "-i", "anoisesrc=d=4:a=0.01:seed=3", "-c:a", "aac", str(source))
    check = forensics.check_audio_continuity(source, AUDIO, None, "ffmpeg", 30)
    assert check.status == "measured" and check.facts["windows"] >= 3


def test_integrity_reuses_the_upload_hash():
    check = forensics.check_integrity(VIDEO)
    assert check.title == "Integrity (chain of custody)"
    assert check.facts == {"sha256": "a" * 64, "size_bytes": 10}


# --------------------------------------------------------------------------------------------------
# /v1/analyze integration
# --------------------------------------------------------------------------------------------------

@pytest.fixture
def isolated(monkeypatch, tmp_path):
    monkeypatch.setattr(settings, "report_db_path", tmp_path / "deeptrace.db")
    monkeypatch.setattr(settings, "report_media_dir", tmp_path / "media")
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{tmp_path / 'workflow.db'}")
    monkeypatch.setattr(settings, "auth_enabled", False)
    for name in ("efficientnet_command", "scene_command", "aasist_command", "gan_artifact_command",
                 "vocoder_artifact_command", "micro_expression_command", "review_signals_command"):
        monkeypatch.setattr(settings, name, None)
    from deeptrace.db.session import reset_engine
    reset_engine()


def wav_upload() -> bytes:
    output = io.BytesIO()
    write_wav(output, np.random.default_rng(2).normal(0, 0.01, 16000 * 3))
    return output.getvalue()


def test_analyze_returns_forensics_in_panel_order(isolated, monkeypatch, tmp_path):
    probe(monkeypatch, tmp_path, "print(json.dumps({'tool': 't', 'store': None}))")
    report = client.post("/v1/analyze", files={"file": ("voice.wav", wav_upload(), "audio/wav")}).json()
    assert [item["check_id"] for item in report["forensics"]] == ["provenance", "file_facts", "structure", "integrity", "audio_continuity"]
    by_id = {item["check_id"]: item for item in report["forensics"]}
    assert by_id["integrity"]["facts"]["sha256"] == report["media"]["sha256"]
    assert by_id["structure"]["status"] == "not_applicable"
    assert all(item["validated"] is False for item in report["forensics"])
    assert client.get(f"/v1/analyses/{report['analysis_id']}").json()["forensics"] == report["forensics"]
    assert client.get(f"/v1/reports/{report['report_id']}").json()["forensics"] == report["forensics"]


def test_analyze_succeeds_when_every_forensic_check_fails(isolated, monkeypatch, tmp_path):
    def broken(*args, **kwargs):
        raise RuntimeError("tool exploded")
    for name in ("check_provenance", "check_file_facts", "check_structure", "check_integrity", "check_audio_continuity"):
        monkeypatch.setattr(forensics, name, broken)
    response = client.post("/v1/analyze", files={"file": ("voice.wav", wav_upload(), "audio/wav")})
    assert response.status_code == 200
    assert {item["status"] for item in response.json()["forensics"]} == {"error"}
    monkeypatch.setattr(forensics, "run_forensics", broken)
    response = client.post("/v1/analyze", files={"file": ("voice.wav", wav_upload(), "audio/wav")})
    assert response.status_code == 200 and response.json()["forensics"] == []


def test_forensics_run_concurrently_with_sequential_detectors(isolated, monkeypatch):
    import threading
    seen = {}
    monkeypatch.setattr(api, "_forensic_evidence", lambda *a: seen.setdefault("thread", threading.current_thread().name) and ([], {}))
    monkeypatch.setattr(settings, "max_parallel_runners", 1)
    assert client.post("/v1/analyze", files={"file": ("voice.wav", wav_upload(), "audio/wav")}).status_code == 200
    assert seen["thread"].startswith("deeptrace-forensics")


# --------------------------------------------------------------------------------------------------
# C6 artifact endpoints: same authorization as media
# --------------------------------------------------------------------------------------------------

@pytest.fixture
def secured(monkeypatch, tmp_path, isolated):
    monkeypatch.setattr(settings, "auth_enabled", True)
    monkeypatch.setattr(settings, "auth_mode", "employee")
    for role, (user, password) in {"employee": ("dps.employee", "analyst-pass"), "admin": ("dps.admin", "admin-pass")}.items():
        monkeypatch.setattr(settings, f"{role}_username", user)
        monkeypatch.setattr(settings, f"{role}_password", password)
    monkeypatch.setattr(settings, "jwt_secret", "test-secret-that-is-long-enough-for-tests")


def login(username, password):
    token = client.post("/v1/auth/login", json={"username": username, "password": password}).json()["access_token"]
    return {"Authorization": f"Bearer {token}"}


@needs_ffmpeg
def test_artifact_endpoints_follow_media_authorization(secured, mp4s, tmp_path):
    owner = login("dps.employee", "analyst-pass")
    admin = login("dps.admin", "admin-pass")
    client.post("/v1/users", headers=admin, json={"username": "other.officer", "password": "long-enough",
        "role": "investigator", "display_name": "Other"})
    other = login("other.officer", "long-enough")
    video = client.post("/v1/analyze", headers=owner, files={"file": ("clip.mp4", mp4s[0].read_bytes(), "video/mp4")}).json()
    for artifact, kind in (("keyframes.zip", "application/zip"), ("spectrogram.png", "image/png"),
                           ("spectrogram-track.png", "image/png")):
        url = f"/v1/analyses/{video['analysis_id']}/forensics/{artifact}"
        for headers in (owner, admin):
            response = client.get(url, headers=headers)
            assert response.status_code == 200 and response.headers["content-type"] == kind
            assert response.headers["cache-control"] == "no-store"
        assert client.get(url, headers=other).status_code == 404
        assert client.get(f"/v1/analyses/{video['analysis_id']}/media", headers=other).status_code == 404
        assert client.get(url).status_code == 401
    archive = zipfile.ZipFile(io.BytesIO(client.get(f"/v1/analyses/{video['analysis_id']}/forensics/keyframes.zip",
        headers=owner).content))
    assert archive.namelist() and all(name.startswith("kf_") and name.endswith(".jpg") for name in archive.namelist())
    assert client.get(f"/v1/analyses/{video['analysis_id']}/forensics/other.bin", headers=owner).status_code == 404


@needs_ffmpeg
def test_artifact_endpoints_404_without_the_needed_stream(secured, tmp_path):
    owner = login("dps.employee", "analyst-pass")
    audio = client.post("/v1/analyze", headers=owner, files={"file": ("voice.wav", wav_upload(), "audio/wav")}).json()
    response = client.get(f"/v1/analyses/{audio['analysis_id']}/forensics/keyframes.zip", headers=owner)
    assert response.status_code == 404 and "only available for video" in response.json()["detail"]
    assert client.get(f"/v1/analyses/{audio['analysis_id']}/forensics/spectrogram.png", headers=owner).status_code == 200
    silent = tmp_path / "silent.mp4"
    ffmpeg("-f", "lavfi", "-i", "testsrc=d=1:s=160x120", "-c:v", "libx264", str(silent))
    video = client.post("/v1/analyze", headers=owner, files={"file": ("silent.mp4", silent.read_bytes(), "video/mp4")}).json()
    response = client.get(f"/v1/analyses/{video['analysis_id']}/forensics/spectrogram.png", headers=owner)
    assert response.status_code == 404 and "no audio stream" in response.json()["detail"]
