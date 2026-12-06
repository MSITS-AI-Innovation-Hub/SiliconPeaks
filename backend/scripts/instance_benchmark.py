#!/usr/bin/env python3
"""Compare EC2 instance types on the same upload. Standard library only; run on the host from the repo root.

  run      Send one file to POST /v1/analyze several times and save the timings to
           bench-<instance type>.json. With --restart the first request is a cold start.
  compare  Print one table from the bench-*.json files gathered from every instance.

  export DEEPTRACE_BENCHMARK_TOKEN=...   # omit when auth is disabled
  python3 backend/scripts/instance_benchmark.py run sample.mp4 --runs 5 --restart
  python3 backend/scripts/instance_benchmark.py compare bench-*.json

Use the same file, profile (core / all-models) and settings on every instance, or the numbers mean nothing.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import statistics
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

# Approximate us-east-1 on-demand $/hr, only used for the cost-per-analysis column. Check current pricing.
PRICES = {"g5.xlarge": 1.006, "g5.2xlarge": 1.212, "g4dn.xlarge": 0.526, "c7i.xlarge": 0.1785,
          "c7i.2xlarge": 0.357, "m7i.2xlarge": 0.4032, "c7a.2xlarge": 0.4106}
STAGE = re.compile(r"^(\S.*?)\s{2,}(\d+\.\d+) s$")  # non-indented rows only, TOTAL included


def instance_type() -> str:
    try:
        token = urllib.request.urlopen(urllib.request.Request(
            "http://169.254.169.254/latest/api/token", method="PUT",
            headers={"X-aws-ec2-metadata-token-ttl-seconds": "60"}), timeout=2).read().decode()
        return urllib.request.urlopen(urllib.request.Request(
            "http://169.254.169.254/latest/meta-data/instance-type",
            headers={"X-aws-ec2-metadata-token": token}), timeout=2).read().decode()
    except OSError:
        return "local"


def compose(args: argparse.Namespace, *cmd: str) -> subprocess.CompletedProcess:
    return subprocess.run(["docker", "compose", "--env-file", args.env_file, *cmd],
                          capture_output=True, text=True, check=True)


def wait_healthy(url: str, timeout: float = 600) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            if urllib.request.urlopen(f"{url}/health", timeout=5).status == 200:
                return
        except OSError:
            pass
        time.sleep(3)
    sys.exit("backend did not become healthy")


def profiles_since(args: argparse.Namespace, since: str) -> list[dict[str, float]]:
    """Parse the non-indented stage rows of every DEEPTRACE PROFILE summary logged since ``since``."""
    logs = compose(args, "logs", "--no-log-prefix", "--since", since, "backend").stdout
    found, current = [], None
    for line in logs.splitlines():
        line = re.sub(r"^.*?(?=DEEPTRACE PROFILE$)", "", line.rstrip())
        if line == "DEEPTRACE PROFILE":
            current = {}
        elif current is not None:
            if line.startswith("workload:"):
                found.append(current)
                current = None
            elif (match := STAGE.match(line)):
                current[match.group(1).strip()] = float(match.group(2))
    return found


def run(args: argparse.Namespace) -> None:
    kind = args.label or instance_type()
    since = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    if args.restart:
        print("restarting backend for a cold first request ...")
        compose(args, "restart", "backend")
        wait_healthy(args.url)
    token = os.environ.get("DEEPTRACE_BENCHMARK_TOKEN")
    walls = []
    for i in range(args.runs):
        cmd = ["curl", "-sS", "-o", "/dev/null", "-w", "%{http_code} %{time_total}",
               "-F", f"file=@{args.file}", f"{args.url}/v1/analyze"]
        if token:
            cmd[1:1] = ["-H", f"Authorization: Bearer {token}"]
        code, seconds = subprocess.run(cmd, capture_output=True, text=True, check=True).stdout.split()
        if code != "200":
            sys.exit(f"run {i + 1}: HTTP {code}")
        walls.append(float(seconds))
        print(f"run {i + 1}/{args.runs}: {float(seconds):.2f} s")
    time.sleep(2)  # let the last summary reach the log
    result = {"instance": kind, "file": Path(args.file).name, "cold_first": args.restart,
              "cpus": os.cpu_count(), "wall_seconds": walls, "profiles": profiles_since(args, since)}
    out = Path(f"bench-{kind}.json")
    out.write_text(json.dumps(result, indent=2))
    print(f"wrote {out} ({len(result['profiles'])} profile summaries)")


def compare(args: argparse.Namespace) -> None:
    rows = [json.loads(Path(p).read_text()) for p in args.files]
    stages = sorted({s for r in rows for p in r["profiles"] for s in p if s != "TOTAL"})
    head = ["instance", "cpus", "cold s", "warm med s", "$/hr", "$/1k analyses"]
    table = []
    for r in rows:
        walls = r["wall_seconds"]
        warm = walls[1:] if r["cold_first"] and len(walls) > 1 else walls
        med = statistics.median(warm)
        price = PRICES.get(r["instance"].split("-")[0])  # labels like c7i.2xlarge-omp4 keep the type first
        warm_profiles = r["profiles"][1:] if r["cold_first"] and len(r["profiles"]) > 1 else r["profiles"]
        stage_meds = [statistics.median([p.get(s, 0.0) for p in warm_profiles]) if warm_profiles else None
                      for s in stages]
        table.append([r["instance"], str(r["cpus"]), f"{walls[0]:.1f}" if r["cold_first"] else "-",
                      f"{med:.1f}", f"{price:.3f}" if price else "?",
                      f"{price * med / 3.6:.2f}" if price else "?"]
                     + [f"{v:.1f}" if v is not None else "-" for v in stage_meds])
    head += stages
    widths = [max(len(h), *(len(t[i]) for t in table)) for i, h in enumerate(head)]
    for line in [head, ["-" * w for w in widths], *sorted(table, key=lambda t: float(t[3]))]:
        print("  ".join(c.ljust(w) for c, w in zip(line, widths)))
    print("\nStage columns are warm medians of the top-level DEEPTRACE PROFILE rows. "
          "$/1k assumes one analysis at a time on an otherwise idle instance.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("file")
    r.add_argument("--runs", type=int, default=5)
    r.add_argument("--restart", action="store_true", help="restart the backend first so run 1 is cold")
    r.add_argument("--url", default="http://127.0.0.1:8000")
    r.add_argument("--env-file", default=".env")
    r.add_argument("--label", help="override the instance type read from instance metadata")
    c = sub.add_parser("compare")
    c.add_argument("files", nargs="+")
    parsed = parser.parse_args()
    run(parsed) if parsed.cmd == "run" else compare(parsed)
