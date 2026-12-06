"""Read C2PA Content Credentials from one file and print the manifest store as JSON.

Run by deeptrace/forensics.py as ``python -I c2pa_probe.py FILE`` so the native c2pa library gets a
timeout and cannot take down the API process. It never uses the network: remote-manifest and OCSP
fetching are disabled. Standard library and c2pa-python only.

Output (stdout, one JSON object):
  {"tool": "...", "store": {...} | null}   manifest store, or null when the file has no credentials
  {"tool": "...", "unsupported": true}     the file type cannot carry credentials
Exit code 3: c2pa-python is not installed. Any other failure exits nonzero with a message on stderr.
"""
import json
import sys


def main(argv: list[str]) -> int:
    try:
        import c2pa
        from importlib.metadata import version
    except ImportError:
        print("c2pa-python is not installed", file=sys.stderr)
        return 3
    tool = f"c2pa-python {version('c2pa-python')} (c2pa-rs {c2pa.sdk_version()})"
    settings = c2pa.Settings()
    settings.set("verify.remote_manifest_fetch", "false")
    settings.set("verify.ocsp_fetch", "false")
    try:
        reader = c2pa.Reader.try_create(argv[0], context=c2pa.Context(settings))
    except c2pa.C2paError.NotSupported:
        print(json.dumps({"tool": tool, "unsupported": True}))
        return 0
    if reader is None:
        print(json.dumps({"tool": tool, "store": None}))
        return 0
    with reader:
        store = json.loads(reader.json())
    print(json.dumps({"tool": tool, "store": store}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
