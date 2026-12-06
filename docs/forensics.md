# Forensic evidence panel

Every upload gets a **forensic evidence panel**: facts about the file and its signal, measured without AI. It sits next to the detector results and is never merged with them. There are no scores, no verdicts and no fusion. Findings are neutral notices, leads for an investigator to check.

> These forensic facts support human review. None of them alone establishes that media is genuine or manipulated. Metadata and file structure can be stripped or edited.

The panel always shows that note. Code: `backend/deeptrace/forensics.py`, `backend/deeptrace/c2pa_probe.py`, `frontend/components/forensic-evidence.tsx`. Contract: [api.md](api.md#forensic-evidence-forensiccheck).

## How it runs

- On every upload, whatever screening questions were selected. `api.py` runs it as a background job of `_run_jobs`, on its own thread, alongside the detector jobs. It loads no model, so it does not count against `DEEPTRACE_MAX_PARALLEL_RUNNERS` and adds little wall time. Per-check timings appear in the request profile (`forensics: <check>`).
- No model code and no torch in the API process. Tools run as subprocesses without a shell (like `media.py`), each with a timeout (`DEEPTRACE_FORENSICS_TIMEOUT_SECONDS`, default 30). The rest is small pure-Python or numpy code.
- A missing tool gives `unavailable`. A timeout or crash gives `error`. A forensic failure never fails `/v1/analyze`.
- **Nothing is sent to any external service.** C2PA remote-manifest and OCSP fetching are disabled. Keyframes are offered for a *manual* reverse-image search (Google Lens, TinEye, Bing) only where agency policy allows it.
- Results are stored in the report JSON (`AdvisoryReport.forensics`) and in the first model run's JSON metadata for the workspace. No database columns or tables were added.

## Checks

| Check | What it shows | What it cannot show |
| --- | --- | --- |
| **Provenance (Content Credentials)** | Whether the file carries C2PA credentials; whether the signature validates; issuer, claim generator, signing time, recorded actions (`c2pa.created`, `c2pa.edited`, …); whether an action declares AI-generated content | Missing credentials prove nothing: most platforms and messaging apps strip them. Signer trust is not checked against a trust list (`signer_trusted` is reported separately). A valid signature shows the credentials were not altered after signing, not that their claims are true. |
| **File facts** | Container and brand, codecs and profiles, `encoder` tag, stream handler and compressor names, bitrate, frame rate, resolution, duration, audio rate and channels, stream counts, Make/Model and `com.apple.quicktime.*` / `com.android.*` keys, `CreatorTool`/`Software`, Create/Modify/Media/Track dates, `gps_present` | Metadata can be stripped, rewritten or forged. It describes the file, not the events recorded. **GPS coordinates are never copied** into the report; only whether location metadata exists. |
| **File structure** (MP4/MOV) | Top-level box order (`ftyp,wide,mdat,moov` camera/recorder style vs `ftyp,moov,mdat` faststart/web export), brands, box paths, handler and compressor names, metadata key names; the closest reference fingerprints | Any re-encode overwrites structure, and many apps share muxers. Similarity is a lead, not identification. `not_applicable` for other containers. |
| **Integrity (chain of custody)** | The SHA-256 computed when the upload was received (the same value as `media.sha256`) and the size in bytes | It identifies the received bytes only. It says nothing about custody before upload. |
| **Audio continuity** | Times where the background noise floor changes abruptly | Abrupt changes also occur in genuine recordings (movement, cuts in broadcast edits). Listen before drawing conclusions. `not_applicable` without audio. ENF analysis is not included. |
| **Keyframes** (on demand) | Up to 8 scene-change frames as a ZIP, for manual reverse-image search | Video only. Generated when requested, never cached or sent anywhere. |
| **Spectrogram** (on demand) | ffmpeg `showspectrumpic` image (1600×600, with legend), loaded when the investigator asks for it; a legend-free 1600×200 version is drawn as a lane on the workbench timeline | Requires an audio stream. A spectrogram is for a trained listener's review, not a test. |

### Audio continuity method

Input: the 16 kHz mono WAV that video preparation already extracts, or, for audio uploads, the same decode done by ffmpeg in a temporary directory. Constants in `forensics.py`:

| Constant | Value | Meaning |
| --- | --- | --- |
| `FRAME_SECONDS` | 0.05 | RMS frame length (50 ms) |
| `WINDOW_SECONDS` | 1.0 | Noise-floor window |
| `FLOOR_PERCENTILE` | 10 | The window's noise floor is the 10th percentile of its frame levels (dBFS) |
| `FLOOR_JUMP_DB` | 10.0 | A window whose floor differs from the previous window's by at least 10 dB is reported |
| `SILENCE_DB` | −100 | Levels are clamped here so digital silence does not produce absurd differences |
| `MAX_AUDIO_SECONDS` | 1800 | At most the first 30 minutes are analysed |
| `MAX_CHANGES` | 20 | At most 20 changes are listed; the count is always given |

Timestamps are window starts, e.g. "Background level changes abruptly at 0:07.0 (+14.9 dB)".

### Box walker

A pure-Python ISO BMFF walker reads each box's 32-bit size and 4-character type, handles 64-bit `size==1` and `size==0` (to the end of the enclosing box), and descends into `moov, trak, mdia, minf, stbl, udta, edts, meta, ilst`. For `meta` it skips the 4-byte full-box header unless the box is QuickTime-style (a child `hdlr` starts immediately). It seeks past payloads and reads at most 64 KB from the few small descriptive boxes it parses (`ftyp`, `hdlr`, `stsd`, `keys`); it never reads `mdat`. Depth (8) and box count (4000) are capped, and malformed or truncated input stops the walk with a recorded warning instead of failing.

## Inconsistency rules

A declarative table (`forensics.RULES`): each rule reads normalised evidence and returns a notice or nothing. **Unknown or missing fields never trigger a rule.** Each rule has positive, negative and missing-field tests (`backend/tests/test_forensics.py`).

| Code | Section | Condition | Text (example) |
| --- | --- | --- | --- |
| `reencoded_ffmpeg` | File facts | `encoder` tag starts with `Lavf` or `Lavc` | "Written by FFmpeg-based software (encoder Lavf60.16.100). The file was likely re-encoded." |
| `edit_software_tag` | File facts | `CreatorTool`/`Software` names a known editor (Premiere, After Effects, Final Cut, DaVinci/Resolve, CapCut, InShot, iMovie, VN, KineMaster, PowerDirector, Filmora, Vegas, Media Encoder, Shotcut, OpenShot, Lightworks, Clipchamp, Movavi, LumaFusion, Avid, Camtasia, Kdenlive, HandBrake) | "Metadata names editing software: CapCut." |
| `date_order` | File facts | `ModifyDate` earlier than `CreateDate` (zero dates ignored) | "Modification date precedes creation date." |
| `origin_mismatch` | Structure | Make/Model or Apple/Android keys claim a device, and a non-camera reference matches the structure better than any camera reference | "Metadata claims Apple iPhone 15, but the file structure matches WhatsApp re-encode better." |
| `no_camera_metadata` | File facts | Video with no Make/Model/device keys (only when a metadata tool ran) | "No camera or device metadata (common after messaging or social media, and in generated media)." |
| `generator_traits` | File facts | Weak heuristic: duration within 0.05 s of 4/5/6/8/10 s, 24 fps, and no camera metadata | "Duration, frame rate and missing metadata are common in AI video exports. Weak hint only." |
| `c2pa_ai_declared` | Provenance | An action's `digitalSourceType` is `trainedAlgorithmicMedia` or `compositeWithTrainedAlgorithmicMedia` | "Content Credentials declare AI-generated or AI-composited content." |
| `c2pa_signature_invalid` | Provenance | The validation status reports failures other than an untrusted signer | "Content Credentials failed validation: assertion.dataHash.mismatch." |
| `audio_rate_low` | File facts | Video with a mono audio track at 16 kHz or lower | "Low-rate mono audio in a video. Common in synthetic or heavily processed speech; also in some apps." |
| `noise_floor_change` | Audio continuity | See the method above | "Background level changes abruptly at 0:07.0 (+14.9 dB)." |

All findings have level `notice`. There is deliberately no `high` or `flag` level, and the UI shows them as neutral chips.

## Reference fingerprints

The structure check compares an upload's fingerprint (layout, brands, box paths, handler and compressor names, metadata key names) with the references in `backend/forensics_reference/*.json`, using Jaccard similarity over those feature sets. The top three references with overlap ≥ 0.6 are reported as facts ("structure consistent with: FFmpeg libx264/AAC (faststart) (overlap 0.92)"). The check is `validated: false`.

Each reference is `{label, origin, source_description, created_by, fingerprint}`. `origin` is one of `camera`, `messaging`, `social`, `editor`, `encoder`, `generator`, `other`; `camera` marks a camera original for the `origin_mismatch` rule.

The repository ships two synthetic ffmpeg fixtures (default layout and faststart) for tests. The useful references have to be recorded by the team:

1. Record or export a short sample with the exact device/app/settings (camera originals straight from the device; WhatsApp/Signal/Instagram/TikTok downloads; CapCut/Premiere/DaVinci/iMovie/FFmpeg exports; Sora/Veo/Runway downloads).
2. From `backend/`: `python scripts/forensics/fingerprint.py SAMPLE.mp4 --label "iPhone 15 camera" --origin camera --source "…" --out forensics_reference/iphone15_camera.json`
3. Review the JSON and commit it. **Never commit the sample media**: it can identify people and places, and the repository must not hold case or personal media. The fingerprint holds no metadata values, no GPS and no media bytes.

Details: [`backend/forensics_reference/README.md`](../backend/forensics_reference/README.md).

## Tools, versions and licenses

| Tool | Used for | How it is used | License |
| --- | --- | --- | --- |
| ffprobe / ffmpeg (Debian `ffmpeg`, already in the image) | File facts, audio decode, keyframes, spectrogram | Subprocess | LGPL/GPL (Debian build), not linked |
| ExifTool (Debian `libimage-exiftool-perl`) | File facts (`exiftool -j -G1 -a -n -api largefilesupport=1`) | Subprocess only; not linked into DeepTrace | Perl Artistic License or GPL |
| `c2pa-python` 0.39.0 (c2pa-rs 0.92) | Content Credentials | `c2pa_probe.py` in a subprocess (`python -I`), remote fetching off | MIT OR Apache-2.0 |
| numpy 1.26.4 | Audio continuity | In process | BSD-3-Clause |

`c2pa-python` publishes `manylinux_2_28` wheels for x86_64 and aarch64, so the API image builds on linux/amd64 (AWS) and linux/arm64 (Mac Docker). If the import fails on some platform, the provenance check reports `unavailable`. Each check records the tool and version actually used in `ForensicCheck.tool`.

Keyframe extraction uses `-fps_mode vfr`, the current spelling of the removed `-vsync vfr` (ffmpeg ≥ 5.0), and full-range `yuvj420p` JPEGs, as frame preparation already does. Very short clips fall back to one frame per 5 s and then to the first frame.

## Not included

- ENF (electrical network frequency) matching.
- Image-specific forensics for the Image tab (ELA, JPEG quantization tables, PRNU). Today images get provenance, file facts and integrity only. Check `prnu-python`'s license first. Sherloq (GPL) may be read as an algorithm reference only; reimplement from the papers. TruFor and Noiseprint are AI models with research-only licenses and are out of scope.
- Commercial tools (Amped, Magnet Verify): only published methods are implemented.
