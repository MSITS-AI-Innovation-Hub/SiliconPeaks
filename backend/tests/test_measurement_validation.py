import random

from experiments.measurement_validation import analyze, assign_split, features, report, threshold_at_fpr


def test_features_keep_content_measurements_and_drop_coverage():
    checks = [
        {"technique": "blink", "status": "measured", "measurements": {
            "analyzed_seconds": 30.0, "face_frames": 400, "median_eye_aspect_ratio": 0.31, "closure_candidates": 6,
            "relative_closure_threshold": 0.21}},
        {"technique": "compression", "status": "measured", "measurements": {"mean_grid_ratio": 1.4, "note": "text"}},
        {"technique": "background_noise", "status": "unavailable", "measurements": {"level_changes": 3}},
    ]
    assert features(checks) == {
        "blink.median_eye_aspect_ratio": 0.31, "blink.closure_candidates": 6.0, "blink.closures_per_minute": 12.0,
        "compression.mean_grid_ratio": 1.4,
    }


def test_split_follows_manifest_or_keeps_one_source_together():
    assert assign_split({"id": "a", "split": "validation"}) == "dev"
    assert assign_split({"id": "a", "split": "test"}) == "test"
    first = assign_split({"id": "clip-1", "source_id": "speaker-9"})
    assert all(assign_split({"id": f"clip-{n}", "source_id": "speaker-9"}) == first for n in range(20))


def test_threshold_holds_the_false_alarm_target_on_development_data():
    labels = [0] * 10 + [1] * 10
    scores = [float(n) for n in range(10)] + [float(n) + 5 for n in range(10)]
    threshold = threshold_at_fpr(labels, scores, 0.10)
    assert sum(s >= threshold for s, y in zip(scores, labels) if y == 0) == 1


def test_direction_and_threshold_come_from_dev_only_and_noise_is_not_supported():
    rng = random.Random(7)
    records = []
    for split in ("dev", "test"):
        for label in (0, 1):
            for _ in range(40):
                records.append({"id": f"{split}-{label}-{len(records)}", "label": label, "split": split, "features": {
                    # Manipulated media has a LOWER value here; the analysis must learn the direction on dev.
                    "blink.closures_per_minute": rng.gauss(14 - 8 * label, 2),
                    "compression.mean_grid_ratio": rng.gauss(1.0, 0.2),
                }})
    records.append({"id": "broken", "label": 1, "split": "test", "error": "decode failed"})
    results = {item["measurement"]: item for item in analyze(records)}
    blink = results["blink.closures_per_minute"]
    assert blink["direction"] == "lower = manipulated"
    assert blink["test_auc"] > 0.95 and blink["verdict"] == "candidate"
    assert results["compression.mean_grid_ratio"]["verdict"] == "not supported"
    text = report(list(results.values()), 0.10, 1)
    assert "Files that failed to measure: 1" in text and "`blink.closures_per_minute`" in text


def test_small_samples_are_never_candidates():
    records = [{"id": str(n), "label": n % 2, "split": "dev" if n < 10 else "test",
                "features": {"x.value": float(n % 2)}} for n in range(20)]
    assert analyze(records)[0]["verdict"] == "too few test files"
