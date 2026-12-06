#!/usr/bin/env python3
"""Test whether DeepTrace's supplementary measurements separate genuine from manipulated media.

The review-signals runner (scripts/inference/review_signals.py) records descriptive measurements such as eye
closure, compression block-grid contrast, facial movement, spectral flatness and background-noise changes. They
are shown to investigators but were never validated. This experiment runs the unchanged runner over a labeled
manifest, then for each numeric measurement:

1. picks its direction and a threshold on the development split only (false-alarm rate <= --target-fpr), and
2. reports accuracy, false-alarm rate, recall and AUC on the held-out test split.

Nothing here changes the app. A measurement marked "candidate" is evidence for a later decision, not a
promotion: a detector still needs a frozen rule, a larger test and review before the app may use it.

Manifest: CSV with ``id,path,label`` (label 0 = genuine, 1 = manipulated/synthetic). Optional ``split``
(``dev``/``train``/``validation`` vs ``test``) and ``source_id``; without ``split``, files are assigned by a
hash of ``source_id`` (or ``id``) so clips from one source never land in both splits.

    python experiments/measurement_validation.py run manifest.csv out/ \
        --python .venv-models/bin/python \
        --landmarks models/efficientnetb4/shape_predictor_81_face_landmarks.dat
    python experiments/measurement_validation.py analyze out/        # re-analyze cached measurements
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import subprocess
import sys
from pathlib import Path

RUNNER = Path(__file__).resolve().parents[1] / "scripts" / "inference" / "review_signals.py"
# Coverage bookkeeping, not evidence about the content.
COVERAGE = {
    "analyzed_seconds", "recording_seconds", "source_fps", "landmark_sample_fps", "decoded_frames", "face_frames",
    "landmark_frames_attempted", "frames_measured", "relative_closure_threshold",
}
DEV_SPLITS = {"dev", "train", "validation", "val"}
MIN_PER_CLASS = 20


def read_manifest(path: Path) -> list[dict[str, str]]:
    with path.open(newline="") as stream:
        rows = list(csv.DictReader(stream))
    if not rows or not {"id", "path", "label"}.issubset(rows[0]):
        raise SystemExit("Manifest needs id,path,label columns and at least one row")
    for row in rows:
        if row["label"] not in {"0", "1"}:
            raise SystemExit(f"Label for {row['id']} must be 0 or 1")
        row["split"] = assign_split(row)
    return rows


def assign_split(row: dict[str, str]) -> str:
    split = (row.get("split") or "").strip().lower()
    if split in DEV_SPLITS:
        return "dev"
    if split == "test":
        return "test"
    key = (row.get("source_id") or row["id"]).encode()
    return "dev" if hashlib.sha256(key).digest()[0] % 2 == 0 else "test"


def features(checks: list[dict]) -> dict[str, float]:
    """Numeric content measurements from one runner output, keyed ``technique.measurement``."""
    values: dict[str, float] = {}
    for check in checks:
        if check.get("status") != "measured":
            continue
        measured = check.get("measurements") or {}
        for name, value in measured.items():
            if name in COVERAGE or isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
                continue
            values[f"{check['technique']}.{name}"] = float(value)
        seconds = measured.get("analyzed_seconds")
        if check.get("technique") == "blink" and isinstance(seconds, (int, float)) and seconds > 0:
            values["blink.closures_per_minute"] = float(measured.get("closure_candidates", 0)) * 60 / seconds
    return values


def measure(rows: list[dict[str, str]], out: Path, python: str, landmarks: Path | None, max_seconds: float) -> None:
    """Run the review-signals runner on each file; resumable through ``measurements.jsonl``."""
    out.mkdir(parents=True, exist_ok=True)
    # The runner runs from its own folder (it imports its siblings), so make paths absolute first.
    python = str(Path(python).absolute()) if "/" in python else python  # absolute(): keep the venv symlink
    landmarks = landmarks.resolve() if landmarks else None
    cache = out / "measurements.jsonl"
    done = {json.loads(line)["id"] for line in cache.read_text().splitlines()} if cache.exists() else set()
    with cache.open("a") as stream:
        for index, row in enumerate(rows, 1):
            if row["id"] in done:
                continue
            command = [python, str(RUNNER), "--media", str(Path(row["path"]).resolve()), "--max-seconds", str(max_seconds)]
            if landmarks:
                command += ["--landmarks", str(landmarks)]
            result = subprocess.run(command, text=True, capture_output=True, check=False, cwd=RUNNER.parent)
            record = {"id": row["id"], "label": int(row["label"]), "split": row["split"]}
            try:
                checks = json.loads(result.stdout)["checks"]
                record["features"] = features(checks)
                if not record["features"]:
                    # Nothing measured: keep the runner's reasons (e.g. a missing library) instead of an empty row.
                    reasons = sorted({c["summary"] for c in checks if c.get("status") in {"error", "unavailable"}})
                    record["error"] = "; ".join(reasons) or "No applicable measurement"
            except (json.JSONDecodeError, KeyError, TypeError):
                record["error"] = (result.stderr.strip() or result.stdout.strip())[-500:]
            stream.write(json.dumps(record) + "\n")
            stream.flush()
            print(f"[{index}/{len(rows)}] {row['id']}: {'error' if 'error' in record else len(record['features'])} ", file=sys.stderr)


def auc(labels: list[int], scores: list[float]) -> float:
    """Probability that a random manipulated file scores above a random genuine one (ties count half)."""
    positives = [s for s, y in zip(scores, labels) if y == 1]
    negatives = [s for s, y in zip(scores, labels) if y == 0]
    if not positives or not negatives:
        return float("nan")
    wins = sum((p > n) + 0.5 * (p == n) for p in positives for n in negatives)
    return wins / (len(positives) * len(negatives))


def threshold_at_fpr(labels: list[int], scores: list[float], target: float) -> float:
    """Lowest threshold whose false-alarm rate on these scores is at most ``target`` (flag when score >= t)."""
    genuine = sorted((s for s, y in zip(scores, labels) if y == 0), reverse=True)
    allowed = math.floor(target * len(genuine))
    if allowed >= len(genuine):
        return min(scores)
    return math.nextafter(genuine[allowed], math.inf)


def rates(labels: list[int], scores: list[float], threshold: float) -> dict[str, float | int]:
    tp = sum(s >= threshold and y == 1 for s, y in zip(scores, labels))
    fp = sum(s >= threshold and y == 0 for s, y in zip(scores, labels))
    positives, negatives = labels.count(1), labels.count(0)
    return {"n_genuine": negatives, "n_manipulated": positives, "false_alarms": fp, "hits": tp,
            "fpr": fp / negatives if negatives else float("nan"), "recall": tp / positives if positives else float("nan"),
            "accuracy": (tp + negatives - fp) / len(labels) if labels else float("nan")}


def analyze(records: list[dict], target_fpr: float = 0.10, min_per_class: int = MIN_PER_CLASS) -> list[dict]:
    usable = [item for item in records if "features" in item]
    names = sorted({name for item in usable for name in item["features"]})
    results = []
    for name in names:
        split = {part: [(item["label"], item["features"][name]) for item in usable
                        if item["split"] == part and name in item["features"]] for part in ("dev", "test")}
        dev_labels, dev_scores = [y for y, _ in split["dev"]], [s for _, s in split["dev"]]
        test_labels, test_scores = [y for y, _ in split["test"]], [s for _, s in split["test"]]
        counts = {part: (sum(y == 0 for y, _ in rows), sum(y == 1 for y, _ in rows)) for part, rows in split.items()}
        entry: dict = {"measurement": name, "dev_counts": counts["dev"], "test_counts": counts["test"]}
        if min(counts["dev"]) < 2 or min(counts["test"]) < 2:
            results.append({**entry, "verdict": "insufficient data"})
            continue
        dev_auc = auc(dev_labels, dev_scores)
        sign = -1.0 if dev_auc < 0.5 else 1.0  # direction is chosen on development data only
        dev_scores = [sign * s for s in dev_scores]
        test_scores = [sign * s for s in test_scores]
        threshold = threshold_at_fpr(dev_labels, dev_scores, target_fpr)
        test = rates(test_labels, test_scores, threshold)
        test_auc = auc(test_labels, test_scores)
        enough = min(counts["test"]) >= min_per_class
        candidate = enough and test_auc >= 0.70 and test["fpr"] <= target_fpr + 0.05 and test["recall"] >= 0.5
        results.append({**entry, "direction": "higher = manipulated" if sign > 0 else "lower = manipulated",
            "threshold": sign * threshold, "dev_auc": max(dev_auc, 1 - dev_auc), "test_auc": test_auc, "test": test,
            "verdict": "candidate" if candidate else ("too few test files" if not enough else "not supported")})
    return sorted(results, key=lambda item: -(item.get("test_auc") or 0))


def report(results: list[dict], target_fpr: float, errors: int) -> str:
    def pct(value: float) -> str:
        return "—" if value is None or (isinstance(value, float) and math.isnan(value)) else f"{100 * value:.1f}%"
    lines = [
        "# Supplementary measurement validation", "",
        f"Threshold chosen on the development split for a false-alarm rate of at most {pct(target_fpr)}; "
        "all figures below are on the held-out test split. Files that failed to measure: " + str(errors) + ".", "",
        "| Measurement | Direction | Test AUC | Accuracy | False alarms | Recall | Genuine / manipulated | Verdict |",
        "|---|---|---:|---:|---:|---:|---:|---|",
    ]
    for item in results:
        test = item.get("test")
        if not test:
            lines.append(f"| `{item['measurement']}` | — | — | — | — | — | {item['test_counts'][0]} / {item['test_counts'][1]} | {item['verdict']} |")
            continue
        lines.append(f"| `{item['measurement']}` | {item['direction']} | {item['test_auc']:.3f} | {pct(test['accuracy'])} | "
            f"{test['false_alarms']}/{test['n_genuine']} | {pct(test['recall'])} | {test['n_genuine']} / {test['n_manipulated']} | {item['verdict']} |")
    lines += ["", "\"Candidate\" means test AUC >= 0.70, recall >= 50% and false alarms within 5 points of the target on at "
              f"least {MIN_PER_CLASS} files per class. It is not a validated detector and does not change the app."]
    return "\n".join(lines) + "\n"


def load(out: Path) -> list[dict]:
    cache = out / "measurements.jsonl"
    if not cache.exists():
        raise SystemExit(f"No measurements at {cache}; run the 'run' command first")
    return [json.loads(line) for line in cache.read_text().splitlines() if line.strip()]


def write(out: Path, records: list[dict], target_fpr: float) -> None:
    results = analyze(records, target_fpr)
    errors = sum("error" in item for item in records)
    (out / "results.json").write_text(json.dumps({"target_fpr": target_fpr, "files": len(records), "errors": errors,
        "runner": "review-signals-v1", "results": results}, indent=2))
    (out / "results.md").write_text(report(results, target_fpr, errors))
    print(report(results, target_fpr, errors))


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    run = commands.add_parser("run", help="measure every manifest file, then analyze")
    run.add_argument("manifest", type=Path)
    run.add_argument("out", type=Path)
    run.add_argument("--python", default=sys.executable, help="interpreter with the model runtime (opencv, dlib, librosa)")
    run.add_argument("--landmarks", type=Path, help="81-point dlib landmark model; needed for blink and facial movement")
    run.add_argument("--max-seconds", type=float, default=30)
    run.add_argument("--target-fpr", type=float, default=0.10)
    again = commands.add_parser("analyze", help="re-analyze cached measurements")
    again.add_argument("out", type=Path)
    again.add_argument("--target-fpr", type=float, default=0.10)
    args = parser.parse_args(argv)
    if args.command == "run":
        measure(read_manifest(args.manifest), args.out, args.python, args.landmarks, args.max_seconds)
    write(args.out, load(args.out), args.target_fpr)


if __name__ == "__main__":
    main()
