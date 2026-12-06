"""How a detector's per-sample scores become one flag decision.

A decision threshold means something only together with the statistic it was fitted on, so a
calibration artifact declares its flag rule (`app_policy.flag_rule`) and the analyzer applies that
rule with that threshold. Without a calibrated threshold, analyzers keep their default rule.

- `any_sample`: flag when any frame/window reaches the threshold (the maximum). Its false-alarm
  rate grows with the number of samples, so a threshold fitted on short clips is too loose for
  long ones.
- `top_decile_mean_v1`: flag when the mean of the highest-scoring 10% of samples (at least one)
  reaches the threshold. Equal to the maximum up to 10 samples; on longer media it needs a
  sustained elevated stretch, so its false-alarm rate stays roughly constant with length.
- `mean`: flag when the mean over all samples reaches the threshold.
"""
from __future__ import annotations

from collections.abc import Sequence

ANY_SAMPLE = 'any_sample'
TOP_DECILE_MEAN = 'top_decile_mean_v1'
MEAN = 'mean'
RULES = (ANY_SAMPLE, TOP_DECILE_MEAN, MEAN)

DESCRIPTIONS = {
    ANY_SAMPLE: 'any single {unit} at or above the threshold',
    TOP_DECILE_MEAN: 'mean of the highest-scoring 10% of {unit}s (at least one) at or above the threshold',
    MEAN: 'mean over all {unit}s at or above the threshold',
}


def top_decile_count(n: int) -> int:
    """ceil(n / 10) without float rounding (0.1 * 30 is 3.0000000000000004)."""
    if n < 1:
        raise ValueError('No samples')
    return (n + 9) // 10


def flag_score(rule: str, scores: Sequence[float]) -> float:
    """The statistic `rule` compares against the threshold, on the probability scale."""
    if not scores:
        raise ValueError('No samples')
    if rule == ANY_SAMPLE:
        return max(scores)
    if rule == TOP_DECILE_MEAN:
        k = top_decile_count(len(scores))
        return sum(sorted(scores, reverse=True)[:k]) / k
    if rule == MEAN:
        return sum(scores) / len(scores)
    raise ValueError(f'Unknown flag rule {rule!r}')


def describe(rule: str, unit: str) -> str:
    return DESCRIPTIONS[rule].format(unit=unit)
