"""Record the ISO BMFF structure fingerprint of a reference sample (MP4/MOV) for the forensic matcher.

Usage (from backend/):
  python scripts/forensics/fingerprint.py SAMPLE.mp4 --label "iPhone 15 camera" --origin camera \\
      --source "Recorded on an iPhone 15, default camera app, 1080p30, never shared" \\
      --out forensics_reference/iphone15_camera.json

Only the fingerprint is written: box layout, brands, box paths, handler/compressor names and metadata
key names. No values, no media bytes, no GPS. Commit the JSON, never the sample (docs/forensics.md).
"""
import argparse
import getpass
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from deeptrace.forensics import fingerprint, walk_boxes  # noqa: E402

ORIGINS = ("camera", "messaging", "social", "editor", "encoder", "generator", "other")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("sample", type=Path)
    parser.add_argument("--label", required=True, help='Short name shown in reports, e.g. "WhatsApp re-encode"')
    parser.add_argument("--origin", choices=ORIGINS, default="other",
        help="camera = an original camera recording; used by the origin_mismatch rule")
    parser.add_argument("--source", default="", help="How the sample was produced (device, app, settings)")
    parser.add_argument("--created-by", default=None, help="Who recorded it (defaults to the current user)")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    walk = walk_boxes(args.sample)
    if walk.warnings:
        print("warning: box walk stopped early: " + ", ".join(walk.warnings), file=sys.stderr)
    record = {"label": args.label, "origin": args.origin, "source_description": args.source,
        "created_by": args.created_by or getpass.getuser(), "fingerprint": fingerprint(walk)}
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(record, indent=2, ensure_ascii=False) + "\n")
    print(f"wrote {args.out} ({len(record['fingerprint']['paths'])} box paths)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
