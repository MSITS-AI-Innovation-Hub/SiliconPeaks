"""Pure-Python score calibration shared by every detector's calibration experiment.

No torch or numpy: runs in the API test environment. Records are dicts with
`label` (1 = fake/spoof), `group` (speaker, source video, generator or real-image
source) and spoof/fake-oriented log-odds columns.
"""
from __future__ import annotations

from collections import defaultdict
import math
import random

EPS = 1e-12
ECE_BINS = 15
FPR_CAPS = (0.01, 0.05)
BOOTSTRAP_SAMPLES = 200


def sigmoid(x):
    if x >= 0:
        return 1 / (1 + math.exp(-x))
    e = math.exp(x)
    return e / (1 + e)


def log_sigmoid(x):
    return -math.log1p(math.exp(-x)) if x >= 0 else x - math.log1p(math.exp(x))


def logit(p):
    p = min(1 - EPS, max(EPS, float(p)))
    return math.log(p) - math.log1p(-p)


def mean_logit(window_logodds):
    """Log-odds of the mean of per-sample probabilities (the runners' displayed mean)."""
    return logit(sum(sigmoid(v) for v in window_logodds) / len(window_logodds))


def top_decile_logit(sample_logodds):
    """Log-odds of the mean probability of the top 10% of samples (at least one): the app's
    `top_decile_mean_v1` flag statistic (deeptrace.ml.flag_rules)."""
    k = (len(sample_logodds) + 9) // 10
    if not k:
        raise ValueError('No samples')
    top = sorted(sample_logodds, reverse=True)[:k]
    # One sample is the maximum itself; skip the probability round trip, which saturates large log-odds.
    return top[0] if k == 1 else mean_logit(top)


def balanced_weights(labels):
    positives = sum(1 for y in labels if y == 1)
    negatives = len(labels) - positives
    if not positives or not negatives:
        raise ValueError('Calibration needs both classes')
    n = len(labels)
    return [n / (2 * (positives if y == 1 else negatives)) for y in labels]


def fit_platt(z, labels, weights=None, iterations=100):
    """Weighted Newton logistic regression on log-odds with Platt (1999) smoothed targets."""
    if len(z) != len(labels) or not z:
        raise ValueError('scores and labels are required')
    weights = weights or [1.0] * len(z)
    positives = sum(w for w, y in zip(weights, labels) if y == 1)
    negatives = sum(w for w, y in zip(weights, labels) if y == 0)
    high, low = (positives + 1) / (positives + 2), 1 / (negatives + 2)
    targets = [high if y == 1 else low for y in labels]

    def loss(a, b):
        return -sum(w * (t * log_sigmoid(a * x + b) + (1 - t) * log_sigmoid(-(a * x + b)))
                    for x, t, w in zip(z, targets, weights))

    a, b = 1.0, 0.0
    current = loss(a, b)
    for _ in range(iterations):
        ga = gb = haa = hab = hbb = 0.0
        for x, t, w in zip(z, targets, weights):
            p = sigmoid(a * x + b)
            r, s = w * (p - t), w * p * (1 - p)
            ga += r * x; gb += r
            haa += s * x * x; hab += s * x; hbb += s
        haa += 1e-9; hbb += 1e-9
        det = haa * hbb - hab * hab
        if det <= 0:
            break
        da, db = (hbb * ga - hab * gb) / det, (haa * gb - hab * ga) / det
        step = 1.0
        while step > 1e-8:
            candidate = loss(a - step * da, b - step * db)
            if candidate <= current:
                break
            step /= 2
        else:
            break
        a, b = a - step * da, b - step * db
        improvement, current = current - candidate, candidate
        if improvement < 1e-10 * max(1.0, abs(current)):
            break
    if not (math.isfinite(a) and math.isfinite(b)) or a <= 0:
        raise RuntimeError('Calibration fit did not produce a finite increasing map')
    return a, b


def apply_platt(z, slope, intercept, prior=0.5):
    """Calibrated probability; `prior` re-targets the 0.5 reference prevalence."""
    return sigmoid(slope * z + intercept + logit(prior))


def roc_sweep(z, labels):
    """(threshold, false-positive rate, true-positive rate) for 'flag if z >= threshold', ties grouped."""
    positives = sum(labels)
    negatives = len(labels) - positives
    if not positives or not negatives:
        raise ValueError('ROC needs both classes')
    pairs = sorted(zip(z, labels), key=lambda item: -item[0])
    points, tp, fp, index = [(math.inf, 0.0, 0.0)], 0, 0, 0
    while index < len(pairs):
        threshold = pairs[index][0]
        while index < len(pairs) and pairs[index][0] == threshold:
            tp += pairs[index][1]; fp += 1 - pairs[index][1]; index += 1
        points.append((threshold, fp / negatives, tp / positives))
    return points


def auc(z, labels):
    points = roc_sweep(z, labels)
    return sum((x1 - x0) * (y0 + y1) / 2 for (_, x0, y0), (_, x1, y1) in zip(points, points[1:]))


def eer_point(z, labels):
    """ASVspoof-style EER: the swept threshold minimising max(FPR, FNR)."""
    best = min(roc_sweep(z, labels)[1:], key=lambda p: (max(p[1], 1 - p[2]), -p[0]))
    return {'threshold_logit': best[0], 'eer': max(best[1], 1 - best[2]), 'fpr': best[1], 'tpr': best[2]}


def capped_point(z, labels, cap):
    """Highest recall whose false-positive rate on genuine media stays at or below `cap`."""
    eligible = [p for p in roc_sweep(z, labels)[1:] if p[1] <= cap]
    if not eligible:
        return None
    best = max(eligible, key=lambda p: (p[2], p[0]))
    return {'threshold_logit': best[0], 'fpr': best[1], 'tpr': best[2]}


def rates(z, labels, threshold):
    flagged = [x >= threshold for x in z]
    negatives = sum(1 for y in labels if y == 0)
    positives = len(labels) - negatives
    return {'fpr': sum(f for f, y in zip(flagged, labels) if y == 0) / negatives if negatives else None,
            'tpr': sum(f for f, y in zip(flagged, labels) if y == 1) / positives if positives else None,
            'genuine': negatives, 'fake': positives}


def weighted_quality(probabilities, labels, weights, bins=ECE_BINS):
    total = sum(weights)
    nll = -sum(w * math.log(min(1 - EPS, max(EPS, p if y else 1 - p)))
               for p, y, w in zip(probabilities, labels, weights)) / total
    brier = sum(w * (p - y) ** 2 for p, y, w in zip(probabilities, labels, weights)) / total
    mass, hits, confidence = [0.0] * bins, [0.0] * bins, [0.0] * bins
    for p, y, w in zip(probabilities, labels, weights):
        i = min(bins - 1, int(p * bins))
        mass[i] += w; hits[i] += w * y; confidence[i] += w * p
    ece = sum(abs(hits[i] - confidence[i]) for i in range(bins)) / total
    curve = [{'bin_start': i / bins, 'mean_probability': confidence[i] / mass[i],
              'fraction_fake': hits[i] / mass[i], 'weight': mass[i] / total} for i in range(bins) if mass[i]]
    return {'nll': nll, 'brier': brier, 'ece': ece, 'reliability': curve}


def _group_classes(records):
    classes = defaultdict(set)
    for r in records:
        classes[r['group']].add(r['label'])
    mixed = sorted(g for g, c in classes.items() if c == {0, 1})
    fake_only = sorted(g for g, c in classes.items() if c == {1})
    genuine_only = sorted(g for g, c in classes.items() if c == {0})
    return mixed, fake_only, genuine_only


def group_folds(records, k=5):
    """Deterministic group folds that each hold out both classes where the data allow it.

    Groups containing fakes (mixed first, then fake-only) are dealt round-robin; genuine-only
    groups continue dealing from where mixed groups stopped, so folds without a mixed group
    still receive genuine media."""
    mixed, fake_only, genuine_only = _group_classes(records)
    k = max(1, min(k, len(mixed) + len(fake_only), len(mixed) + len(genuine_only)))
    folds = [[] for _ in range(k)]
    for i, group in enumerate(mixed + fake_only):
        folds[i % k].append(group)
    for i, group in enumerate(genuine_only):
        folds[(len(mixed) + i) % k].append(group)
    return folds


def group_cv(records, display, flag, k=5):
    """Out-of-fold calibration quality and threshold transfer to unseen groups."""
    folds = group_folds(records, k)
    raw, calibrated, weights_all, labels_all = [], [], [], []
    transfer = {'eer': defaultdict(int), **{f'fpr_cap_{c:g}': defaultdict(int) for c in FPR_CAPS}}
    skipped = []
    for held_groups in folds:
        held_set = set(held_groups)
        train = [r for r in records if r['group'] not in held_set]
        held = [r for r in records if r['group'] in held_set]
        train_labels = [r['label'] for r in train]
        if len(set(train_labels)) < 2 or len({r['label'] for r in held}) < 2:
            skipped.append(held_groups)
            continue
        slope, intercept = fit_platt([r[display] for r in train], train_labels, balanced_weights(train_labels))
        held_labels = [r['label'] for r in held]
        raw += [sigmoid(r[display]) for r in held]
        calibrated += [apply_platt(r[display], slope, intercept) for r in held]
        labels_all += held_labels
        weights_all += balanced_weights(held_labels)
        flag_train = [r[flag] for r in train]
        chosen = {'eer': eer_point(flag_train, train_labels)}
        chosen.update({f'fpr_cap_{c:g}': capped_point(flag_train, train_labels, c) for c in FPR_CAPS})
        for name, point in chosen.items():
            if point is None:
                continue
            for r in held:
                hit = r[flag] >= point['threshold_logit']
                transfer[name]['fp' if r['label'] == 0 and hit else 'tn' if r['label'] == 0 else 'tp' if hit else 'fn'] += 1
    summary = {}
    for name, c in transfer.items():
        negatives, positives = c['fp'] + c['tn'], c['tp'] + c['fn']
        summary[name] = {**dict(c), 'fpr': c['fp'] / negatives if negatives else None,
                         'tpr': c['tp'] / positives if positives else None}
    return {'folds': len(folds) - len(skipped), 'fold_groups': folds, 'skipped_folds': skipped,
            'raw_score_as_probability': weighted_quality(raw, labels_all, weights_all) if raw else None,
            'calibrated': weighted_quality(calibrated, labels_all, weights_all) if raw else None,
            'threshold_transfer_to_held_out_groups': summary}


def bootstrap_parameters(records, display, n=BOOTSTRAP_SAMPLES, seed=20261130):
    """Cluster bootstrap over groups (stratified so both classes stay present) -> [(slope, intercept)].

    The spread of calibrated probabilities across these refits is the reported uncertainty of
    the calibration itself. It does not cover domain shift beyond the calibration data."""
    by_group = defaultdict(list)
    for r in records:
        by_group[r['group']].append(r)
    mixed, fake_only, genuine_only = _group_classes(records)
    strata = [s for s in (mixed, fake_only, genuine_only) if s]
    rng = random.Random(seed)
    params = []
    attempts = 0
    while len(params) < n and attempts < n * 3:
        attempts += 1
        sample = [r for stratum in strata for g in (rng.choice(stratum) for _ in stratum) for r in by_group[g]]
        labels = [r['label'] for r in sample]
        if len(set(labels)) < 2:
            continue
        try:
            params.append(fit_platt([r[display] for r in sample], labels, balanced_weights(labels)))
        except RuntimeError:
            continue
    if len(params) < n // 2:
        raise RuntimeError('Too few successful bootstrap refits')
    return params


def quantile(values, q):
    ordered = sorted(values)
    position = (len(ordered) - 1) * q
    low, high = math.floor(position), math.ceil(position)
    return ordered[low] + (ordered[high] - ordered[low]) * (position - low)


def fit_artifact(*, name, records, display, flag, detector_id, provenance, dataset, score_input,
                 flag_statistic, app_policy, limitations, bootstrap=BOOTSTRAP_SAMPLES, k=5):
    """One versioned calibration artifact for one detector score policy."""
    labels = [r['label'] for r in records]
    weights = balanced_weights(labels)
    z = [r[display] for r in records]
    slope, intercept = fit_platt(z, labels, weights)
    flags = [r[flag] for r in records]

    def as_score(point):
        return None if point is None else {**point, 'threshold_score': sigmoid(point['threshold_logit'])}

    thresholds = {'eer': as_score(eer_point(flags, labels))}
    thresholds.update({f'fpr_cap_{c:g}': as_score(capped_point(flags, labels, c)) for c in FPR_CAPS})
    thresholds['current_default_0_5'] = {'threshold_logit': 0.0, 'threshold_score': 0.5, **rates(flags, labels, 0.0)}
    params = bootstrap_parameters(records, display, bootstrap) if bootstrap else []
    groups = {r['group'] for r in records}
    return {
        'schema': 'deeptrace_score_calibration_v1', 'calibration_version': name,
        'detector_id': detector_id, 'app_policy': app_policy,
        'score_input': score_input, 'flag_statistic': flag_statistic,
        'method': 'platt_logit', 'slope': slope, 'intercept': intercept, 'reference_prior': 0.5,
        'apply': 'p = sigmoid(slope*z + intercept + logit(prior)); z = fake-oriented log-odds of the displayed score',
        'uncertainty': {'method': 'group_cluster_bootstrap', 'samples': len(params),
                        'parameters': [[round(a, 6), round(b, 6)] for a, b in params],
                        'covers': 'Calibration-fit uncertainty only; not domain shift.'},
        'calibration_range': {'z_p01': quantile(z, .01), 'z_p99': quantile(z, .99), 'z_min': min(z), 'z_max': max(z)},
        'thresholds': thresholds,
        'in_sample': {'auc': auc(flags, labels),
                      'calibrated': weighted_quality([apply_platt(v, slope, intercept) for v in z], labels, weights),
                      'raw_score_as_probability': weighted_quality([sigmoid(v) for v in z], labels, weights)},
        'group_cv': group_cv(records, display, flag, k),
        'data': {**dataset, 'items': len(records), 'genuine': labels.count(0), 'fake': labels.count(1),
                 'groups': len(groups)},
        'provenance': provenance, 'validated': False, 'limitations': limitations,
    }
