# Forensic structure references

Each `*.json` file here is the **structure fingerprint** of one known MP4/MOV source: a camera original, a messaging or social-media re-encode, an editor export, an encoder, or an AI video generator export. The forensic panel compares an upload's box structure with these fingerprints and reports the closest ones ("structure consistent with: …") as a lead for the investigator. See [docs/forensics.md](../../docs/forensics.md).

**Commit fingerprints only. Never commit the sample media.** The JSON holds box layout, brands, box paths, handler and compressor names, and metadata *key names*. It holds no metadata values, no GPS and no media bytes.

## Shipped fixtures

| File | What it is |
| --- | --- |
| `ffmpeg_default.json` | Synthetic ffmpeg test pattern, libx264/AAC, default muxer layout (`mdat` before `moov`) |
| `ffmpeg_faststart.json` | The same with `-movflags +faststart` (`moov` before `mdat`) |

They exist for tests and as examples. Real references have to be recorded by the team.

## Adding a reference

1. Record or export a short sample (5–10 s is enough) with the exact device, app and settings you want to recognise. Note them down.
   - Camera originals: straight from the phone or camera, never shared or edited. Use `--origin camera`.
   - Re-encodes: send the camera original through WhatsApp, Signal, Instagram, TikTok, etc., and download the result (`--origin messaging` or `social`).
   - Editors: export from CapCut, Premiere, DaVinci Resolve, iMovie… with default settings (`--origin editor`).
   - Generators: download a Sora, Veo or Runway export without re-encoding it (`--origin generator`).
2. From `backend/`, run:

   ```bash
   python scripts/forensics/fingerprint.py /path/to/sample.mp4 \
     --label "iPhone 15 camera (1080p30, HEVC)" --origin camera \
     --source "iPhone 15, iOS 18.1, default camera app, 1080p30 HEVC, not shared" \
     --out forensics_reference/iphone15_camera_1080p30.json
   ```

3. Check the JSON (no values, no location), commit it, and delete or securely store the sample outside the repository.
4. Record one reference per distinct setting that changes the structure (codec, resolution profile, app version). Re-record when an app update changes its export.

`--origin camera` matters: the `origin_mismatch` rule compares camera references with all others.

## Limits

Similarity is a lead, not identification. Any platform that re-encodes a file overwrites its structure, and many apps share the same muxer, so two different sources can match closely.
