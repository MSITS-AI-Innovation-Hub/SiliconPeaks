"""Apply versioned score calibrations to detector results.

A calibration artifact (`backend/calibrations/*.json`, schema `deeptrace_score_calibration_v1`)
is produced offline by `experiments/fit_calibration.py`. It maps one detector score policy to a
probability with Platt scaling on the score's log-odds, and carries group-bootstrap parameter
draws whose spread is reported as a 95% interval.

An artifact applies only when the result's detector, aggregation policy, media kind, model version
and checkpoint all match a policy it declares (`app_policy.media_kinds`); otherwise no probability is
produced. A kind can be declared beyond the one the data came from when the detector sees the same
input there: the audio calibrations also cover video soundtracks (same 16 kHz mono extraction) and the
Community Forensics calibration also covers video frames. `app_policy.media_notes` then states, per
kind, how that input differs from the calibration data; the note is shown with the threshold and the
probability. Calibration never changes the score.

Community Forensics selects a separately calibrated 0.70 operating point supplied by the project owner;
its historical benchmark point remains in the artifact. Score calibration is unchanged.

Two derived outputs:
- a calibrated decision threshold (`decision_threshold`): the highest-recall threshold with at most
  5% false alarms on the calibration data. It only ever raises the default 0.5 rule, because the
  calibration data are in-domain benchmarks and lowering a threshold there would understate false
  alarms elsewhere. Analyzers use it when DEEPTRACE_THRESHOLD_POLICY selects it. The threshold was
  fitted on one flag statistic (`app_policy.flag_rule`, see `deeptrace.ml.flag_rules`), and the
  analyzer applies it to that statistic only.
- an evidence-strength label (`evidence_strength`): the calibrated output expressed as a likelihood
  ratio and named on the ENFSI (2015) verbal scale, using the cautious end of the 95% interval.
"""
from __future__ import annotations

from dataclasses import dataclass
import json
import logging
import math
from pathlib import Path

from deeptrace.ml.flag_rules import RULES as FLAG_RULES
from deeptrace.schemas import ComponentResult

logger = logging.getLogger(__name__)
SCHEMA = 'deeptrace_score_calibration_v1'
EPS = 1e-12
INTERVAL = (0.025, 0.975)
DEFAULT_THRESHOLD = 0.5
KIND_NAMES = {'audio': 'audio recordings', 'image': 'still images', 'video': 'videos'}
OPERATING_POINT = 'fpr_cap_0.05'
THRESHOLD_POLICY = 'calibrated_fpr_cap_0_05'
# ENFSI Guideline for Evaluative Reporting in Forensic Science (2015), verbal equivalents of likelihood ratios.
EVIDENCE_SCALE = ((10_000, 'very strong'), (1_000, 'strong'), (100, 'moderately strong'), (10, 'moderate'), (1, 'weak'))


def _sigmoid(x: float) -> float:
    if x >= 0:
        return 1 / (1 + math.exp(-x))
    e = math.exp(x)
    return e / (1 + e)


def _logit(p: float) -> float:
    p = min(1 - EPS, max(EPS, float(p)))
    return math.log(p) - math.log1p(-p)


def _quantile(values: list[float], q: float) -> float:
    ordered = sorted(values)
    position = (len(ordered) - 1) * q
    low, high = math.floor(position), math.ceil(position)
    return ordered[low] + (ordered[high] - ordered[low]) * (position - low)


@dataclass(frozen=True)
class ThresholdRule:
    threshold: float
    source: str
    note: str
    # The statistic the threshold was fitted on; None keeps the analyzer's default rule.
    flag_rule: str | None = None


def evidence_strength(interval: list[float], prior: float = 0.5) -> dict:
    """Name the cautious end of the calibrated interval on the ENFSI verbal scale.

    The likelihood ratio is posterior odds / prior odds. If the 95% interval straddles the prior,
    the detector output does not support either proposition and the result is 'inconclusive'."""
    prior_logodds = _logit(prior)
    low, high = (math.exp(_logit(p) - prior_logodds) for p in interval)
    if low > 1:
        direction, ratio = 'manipulated', low
    elif high < 1:
        direction, ratio = 'genuine', 1 / high
    else:
        return {'label': 'inconclusive', 'supports': None, 'likelihood_ratio_at_least': None, 'scale': 'ENFSI 2015'}
    label = next(name for bound, name in EVIDENCE_SCALE if ratio >= bound)
    return {'label': label, 'supports': direction, 'likelihood_ratio_at_least': ratio, 'scale': 'ENFSI 2015'}


@dataclass(frozen=True)
class Calibration:
    version: str
    detector_id: str
    aggregation_method: str
    model_version: str
    checkpoint: str
    slope: float
    intercept: float
    parameters: tuple[tuple[float, float], ...]
    z_low: float
    z_high: float
    dataset: str
    limitations: tuple[str, ...]
    media_kinds: tuple[str, ...] = ()
    # (media kind, caveat) for kinds the calibration data did not come from.
    media_notes: tuple[tuple[str, str], ...] = ()
    operating_point: dict | None = None
    flag_rule: str | None = None

    @classmethod
    def from_artifact(cls, data: dict) -> 'Calibration':
        if data.get('schema') != SCHEMA or data.get('method') != 'platt_logit':
            raise ValueError('Unsupported calibration artifact')
        slope, intercept = float(data['slope']), float(data['intercept'])
        parameters = tuple((float(a), float(b)) for a, b in data['uncertainty']['parameters'])
        if not (math.isfinite(slope) and math.isfinite(intercept) and slope > 0):
            raise ValueError('Calibration map must be finite and increasing')
        if len(parameters) < 20 or any(not (math.isfinite(a) and math.isfinite(b)) for a, b in parameters):
            raise ValueError('Calibration needs at least 20 finite bootstrap draws')
        policy = data['app_policy']
        media_kinds = tuple(policy.get('media_kinds') or ())
        if not media_kinds or not set(media_kinds) <= {'audio', 'image', 'video'}:
            raise ValueError('Calibration must declare the media kinds it was fitted on')
        notes = policy.get('media_notes') or {}
        if not isinstance(notes, dict) or not set(notes) <= set(media_kinds) or not all(
                isinstance(text, str) and text for text in notes.values()):
            raise ValueError('media_notes must map declared media kinds to text')
        flag_rule = policy.get('flag_rule')
        if flag_rule is not None and flag_rule not in FLAG_RULES:
            raise ValueError(f'Unknown flag rule {flag_rule!r}')
        point_name = policy.get('threshold_operating_point', OPERATING_POINT)
        separate = point_name == 'separately_calibrated'
        if point_name not in (OPERATING_POINT, 'separately_calibrated'):
            raise ValueError('Unknown threshold operating point')
        point = (data.get('thresholds') or {}).get(point_name)
        if separate and (not point or not point.get('provenance')):
            raise ValueError('Separate calibration needs a threshold and provenance')
        held_out = ((data.get('group_cv') or {}).get('threshold_transfer_to_held_out_groups') or {}).get(point_name)
        operating_point = None
        if point and 0 < float(point['threshold_score']) < 1:
            operating_point = {'threshold': float(point['threshold_score']),
                               'fpr': None if separate else float(point['fpr']),
                               'tpr': None if separate else float(point['tpr']),
                               'held_out_fpr': float(held_out['fpr']) if held_out and not separate else None}
            if separate:
                operating_point['provenance'] = point['provenance']
        elif separate:
            raise ValueError('Separate calibration threshold must be between zero and one')
        return cls(version=data['calibration_version'], detector_id=policy['detector_id'],
                   aggregation_method=policy['aggregation_method'],
                   model_version=data['provenance']['model_version'], checkpoint=data['provenance']['checkpoint'],
                   slope=slope, intercept=intercept, parameters=parameters,
                   z_low=float(data['calibration_range']['z_p01']), z_high=float(data['calibration_range']['z_p99']),
                   dataset=data['data']['name'], limitations=tuple(data.get('limitations', [])),
                   media_kinds=media_kinds, media_notes=tuple(sorted(notes.items())),
                   operating_point=operating_point, flag_rule=flag_rule)

    def media_note(self, media_kind: str | None) -> str | None:
        return dict(self.media_notes).get(media_kind or '')

    def probability(self, z: float, prior: float = 0.5) -> dict:
        shift = _logit(prior)
        point = _sigmoid(self.slope * z + self.intercept + shift)
        draws = [_sigmoid(a * z + b + shift) for a, b in self.parameters]
        return {'probability': point, 'interval': [_quantile(draws, INTERVAL[0]), _quantile(draws, INTERVAL[1])],
                'outside_calibration_range': not (self.z_low <= z <= self.z_high)}


class CalibrationRegistry:
    def __init__(self, calibrations: list[Calibration] | None = None):
        self._by_policy: dict[tuple[str, str, str], Calibration] = {}
        for calibration in calibrations or []:
            for kind in calibration.media_kinds:
                key = (calibration.detector_id, calibration.aggregation_method, kind)
                if key in self._by_policy:
                    raise ValueError(f'Two calibrations for {key}')
                self._by_policy[key] = calibration
        self._all = list(calibrations or [])

    @classmethod
    def load(cls, directory: str | Path | None) -> 'CalibrationRegistry':
        if not directory:
            return cls()
        directory = Path(directory)
        if not directory.is_dir():
            logger.warning('calibration directory %s does not exist; no calibrated probabilities', directory)
            return cls()
        calibrations = []
        for path in sorted(directory.glob('*.json')):
            try:
                calibrations.append(Calibration.from_artifact(json.loads(path.read_text())))
            except (OSError, ValueError, KeyError, TypeError) as exc:
                logger.warning('ignoring calibration %s: %s', path.name, exc)
        return cls(calibrations)

    def __len__(self) -> int:
        return len(self._all)

    def versions(self) -> list[str]:
        return sorted(c.version for c in self._all)

    def _for(self, detector_id, aggregation_method) -> list[Calibration]:
        return [c for c in self._all if (c.detector_id, c.aggregation_method) == (detector_id or '', aggregation_method or '')]

    def decision_threshold(self, detector_id: str | None, aggregation_method: str | None,
                           model_version: str | None, checkpoint: str | None, media_kind: str | None) -> ThresholdRule | None:
        """The selected calibrated threshold when it is stricter than 0.5 and model and media kind match; else None."""
        calibration = self._by_policy.get((detector_id or '', aggregation_method or '', media_kind or ''))
        if calibration is None or calibration.operating_point is None:
            return None
        if (model_version, checkpoint) != (calibration.model_version, calibration.checkpoint):
            return None
        point = calibration.operating_point
        if point['threshold'] <= DEFAULT_THRESHOLD:
            return None
        if provenance := point.get('provenance'):
            note = (f"Calibrated threshold {point['threshold']:.6g}. " + provenance)
            return ThresholdRule(point['threshold'], f'calibrated_separate:{calibration.version}', note, calibration.flag_rule)
        held_out = f", {point['held_out_fpr']:.1%} on held-out groups" if point['held_out_fpr'] is not None else ''
        note = (f"Calibrated threshold {point['threshold']:.6g} ({calibration.version}): highest-recall threshold with at most "
                f"5% false alarms on {calibration.dataset} (false alarms {point['fpr']:.1%}{held_out}; recall {point['tpr']:.1%}). "
                "Benchmark operating point, not a validated DPS threshold.")
        if media_note := calibration.media_note(media_kind):
            note += ' ' + media_note
        return ThresholdRule(point['threshold'], f'{THRESHOLD_POLICY}:{calibration.version}', note, calibration.flag_rule)

    def thresholds(self) -> list[dict]:
        """Per-policy operating points for display."""
        return [{'detector_id': c.detector_id, 'aggregation_method': c.aggregation_method, 'version': c.version,
                 'media_kinds': list(c.media_kinds), 'flag_rule': c.flag_rule, **(c.operating_point or {}),
                 'applies': bool(c.operating_point and c.operating_point['threshold'] > DEFAULT_THRESHOLD)}
                for c in sorted(self._all, key=lambda c: c.version)]

    def apply(self, component: ComponentResult, prior: float = 0.5, *, media_kind: str | None) -> ComponentResult:
        """Return the component with calibrated_probability and calibration details set when an artifact matches."""
        if component.status != 'functional' or component.raw_score is None:
            return component
        calibration = self._by_policy.get((component.detector_id or '', component.aggregation_method or '', media_kind or ''))
        if calibration is None:
            fitted = self._for(component.detector_id, component.aggregation_method)
            if not fitted:
                return component
            kinds = sorted({kind for c in fitted for kind in c.media_kinds})
            return component.model_copy(update={'calibration': {
                'status': 'not_applied', 'version': ', '.join(c.version for c in fitted),
                'reason': f"Calibrated on {' and '.join(KIND_NAMES[k] for k in kinds)} only, not on {KIND_NAMES.get(media_kind or '', 'this media')}."}})
        if (component.model_version, component.checkpoint) != (calibration.model_version, calibration.checkpoint):
            return component.model_copy(update={'calibration': {
                'status': 'not_applied', 'version': calibration.version,
                'reason': 'The running model version or checkpoint differs from the calibrated one.'}})
        z = component_logodds(component)
        result = calibration.probability(z, prior)
        details = {
            'status': 'applied', 'version': calibration.version, 'method': 'platt_logit',
            'probability': result['probability'], 'interval': result['interval'], 'interval_level': 0.95,
            'interval_covers': 'calibration-fit uncertainty only, not differences between the calibration data and this recording',
            'reference_prior': prior, 'dataset': calibration.dataset,
            'outside_calibration_range': result['outside_calibration_range'],
            'evidence': evidence_strength(result['interval'], prior),
            'limitations': list(calibration.limitations) + [n for n in [calibration.media_note(media_kind)] if n],
        }
        return component.model_copy(update={'calibrated_probability': result['probability'], 'calibration': details})


def component_logodds(component: ComponentResult) -> float:
    """Fake-oriented log-odds of the displayed score, from raw logits when the score is a single window."""
    samples = component.samples
    if component.aggregation_method == 'first_window_score' and samples and samples[0].raw_logits \
            and len(samples[0].raw_logits) == 2:
        spoof, bona_fide = samples[0].raw_logits  # AASIST softmax[0] is spoof
        return float(spoof) - float(bona_fide)
    return _logit(component.raw_score)
