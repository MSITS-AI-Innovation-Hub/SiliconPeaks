"""AltFreezing (CVPR 2023) video face-forgery runner: 3D ResNet-50 on 32 consecutive aligned faces.

Follows the authors' demo (vendor/AltFreezing/demo.py at the pinned revision): RetinaFace detection,
68-point landmarks, face tracking, FasterCropAlignXRay to 224 px, ImageNet mean/std on 0-255
pixels, sigmoid of `final_output`. Two deliberate differences, both recorded in the output:

- Sampling: instead of every frame up to 400, it scores `--bursts` runs of 32 consecutive frames
  spread evenly over the first `--max-seconds` of the video, bounding CPU cost.
- Loading: checkpoints are loaded with weights_only and must match the network exactly.

The score is uncalibrated; the authors' demo flags at 0.04, not 0.5.
"""
import argparse
import math
from pathlib import Path
from common import add_sys_path, cached, checkpoint_id, file_key, probability, revision, run

CLIP = 32
HD_EDGE = 1280  # long edge from which face detection runs at half resolution
MEAN = (0.485 * 255, 0.456 * 255, 0.406 * 255)
STD = (0.229 * 255, 0.224 * 255, 0.225 * 255)


def plan_bursts(frame_count, fps, max_seconds, bursts, clip=CLIP):
    """[(start, end)) frame ranges: `bursts` evenly spaced runs of `clip` frames within the first max_seconds."""
    import numpy as np
    limit = frame_count if fps <= 0 else min(frame_count, int(round(fps * max_seconds)))
    if limit <= 0:
        return []
    if limit <= clip:
        return [(0, limit)]
    starts = sorted({int(s) for s in np.linspace(0, limit - clip, bursts).round()})
    return [(s, s + clip) for s in starts]


def mirror_pad(length, clip=CLIP):
    """Indices for a track shorter than the clip, padded by reflection exactly as the authors' demo does."""
    index = list(range(length))
    if length >= clip:
        return index
    pad = clip - 1
    post = index[1:-1][::-1] + index
    post = (post * (pad // len(post) + 1))[:pad]
    pre = index + index[1:-1][::-1]
    pre = (pre * (pad // len(pre) + 1))[-pad:]
    return pre + index + post


def windows(length, clip=CLIP):
    index = mirror_pad(length, clip)
    return [index[i:i + clip] for i in range(len(index) - clip + 1)]


def _state_dict(path):
    import torch
    state = torch.load(path, map_location='cpu', weights_only=True)
    state = state.get('state_dict', state)
    return {k.split('module.', 1)[-1] if k.startswith('module.') else k: v for k, v in state.items()}


def _exact(module, state, name):
    expected, found = set(module.state_dict()), set(state)
    if expected != found:
        raise RuntimeError(f'{name} checkpoint does not match the network '
                           f'(missing {len(expected - found)}, unexpected {len(found - expected)})')
    module.load_state_dict(state, strict=True)


def load_models(repo, weights, detector_weights, landmark_weights, device):
    import torch
    add_sys_path(repo)  # upstream imports its helpers as the `test_tools` package
    import os
    cwd = os.getcwd()
    os.chdir(repo)  # upstream config resolves setting/*.yaml relative to the repository
    try:
        from config import config as cfg
        cfg.init_with_yaml()
        cfg.update_with_yaml('i3d_ori.yaml')
        cfg.freeze()
        from utils.plugin_loader import PluginLoader
        classifier = PluginLoader.get_classifier(cfg.classifier_type)()
    finally:
        os.chdir(cwd)
    if (cfg.clip_size, cfg.imsize) != (CLIP, 224):
        raise RuntimeError('Unexpected AltFreezing configuration')
    # The released checkpoint holds the I3D network itself (`resnet.*`), which the wrapper exposes as
    # `.network` (its `_warped_network` entries are the same module registered twice).
    _exact(classifier.network, _state_dict(weights), 'AltFreezing')
    classifier.to(device).eval()

    from test_tools.ct.detection.alignment import RetinaFace, cfg_mnet
    from test_tools.ct.detection import FaceDetector
    detector = FaceDetector.__new__(FaceDetector)
    detector.gpu_id = -1 if device == 'cpu' else 0
    detector.device = torch.device(device)
    net = RetinaFace(cfg=cfg_mnet, phase='test')
    _exact(net, _state_dict(detector_weights), 'RetinaFace')
    detector.model = net.to(device).eval()

    from test_tools.ct.face_alignment.basenet import MobileNet_GDConv
    from test_tools.ct.face_alignment import LandmarkPredictor
    landmarks = MobileNet_GDConv(136)
    _exact(landmarks, _state_dict(landmark_weights), 'Landmark')
    predictor = LandmarkPredictor.__new__(LandmarkPredictor)
    predictor.device = torch.device(device)
    predictor.model = landmarks.to(device).eval()

    from test_tools.faster_crop_align_xray import FasterCropAlignXRay
    return classifier, detector, predictor, FasterCropAlignXRay(cfg.imsize)


def read_bursts(path, max_seconds, bursts):
    import cv2
    capture = cv2.VideoCapture(str(path))
    if not capture.isOpened():
        raise ValueError('Cannot open video')
    fps = float(capture.get(cv2.CAP_PROP_FPS) or 0)
    if not math.isfinite(fps) or fps < 0:
        fps = 0.  # unknown: the burst plan reads every frame and timestamps assume 25 fps
    limit = int(round(fps * max_seconds)) if fps > 0 else 10 ** 9
    count = 0
    while count < limit and capture.grab():  # count decodable frames; container metadata can be wrong
        count += 1
    capture.release()
    plan = plan_bursts(count, fps, max_seconds, bursts)
    wanted = {i: b for b, (start, end) in enumerate(plan) for i in range(start, end)}
    frames = [[] for _ in plan]
    capture = cv2.VideoCapture(str(path))
    index = 0
    last = max(wanted) if wanted else -1
    while index <= last:
        ok, frame = capture.read()
        if not ok:
            break
        if index in wanted:
            frames[wanted[index]].append(frame[..., ::-1].copy())  # RGB, as upstream cvt=True
        index += 1
    capture.release()
    plan = [(start, start + len(f)) for (start, _), f in zip(plan, frames)]
    return fps, count, plan, frames


def _five(ldm68):
    import numpy as np
    groups = [range(36, 42), range(42, 48), [30], [48], [54]]
    return np.array([ldm68[list(g)].mean(0) for g in groups])


def score_burst(frames, models, device):
    """Mean and per-window sigmoid scores for one burst; None when no face can be tracked."""
    import numpy as np
    import torch
    from test_tools.ct.detection.utils import get_valid_faces
    from test_tools.ct.operations import find_longest, multiple_tracking
    from test_tools.ct.face_alignment import LandmarkPredictor
    from test_tools.utils import get_crop_box
    classifier, detector, predictor, align = models
    # Large frames go through upstream's own scale_detect (half resolution, boxes mapped back): at
    # 1080p full-resolution RetinaFace dominates CPU time. Smaller frames (e.g. FF++) keep full resolution.
    large = max(frames[0].shape[:2]) >= HD_EDGE
    detections = get_valid_faces(detector.scale_detect(frames) if large else detector.detect(frames), thres=0.5)
    faces_by_frame = []
    for frame, faces in zip(frames, detections):
        if not faces:
            faces_by_frame.append([])
            continue
        lm68 = predictor([LandmarkPredictor.prepare_feed(frame, face[0]) for face in faces])
        faces_by_frame.append([(box, lm5 if lm5 is not None else _five(l68), l68, score)
                               for (box, lm5, score), l68 in zip(faces, lm68)])
    frames_with_face = sum(bool(f) for f in faces_by_frame)
    if frames_with_face == 0:
        return None, [], 0
    tracks = multiple_tracking(faces_by_frame)
    spans = [(0, len(faces_by_frame))] * len(tracks)
    if not tracks:
        spans, tracks = find_longest(faces_by_frame)
    mean = torch.tensor(MEAN, device=device).view(1, 3, 1, 1, 1)
    std = torch.tensor(STD, device=device).view(1, 3, 1, 1, 1)
    shape = frames[0].shape[:2]
    scores = []
    for (start, _), track in zip(spans, tracks):
        crops, infos = [], []
        for offset, face in enumerate(track):
            box, lm5, lm68 = face[:3]
            big = get_crop_box(shape, box, scale=0.5)
            top_left = big[:2][None, :]
            x1, y1, x2, y2 = big
            crops.append(frames[start + offset][y1:y2, x1:x2])
            infos.append(((box.reshape(2, 2) - top_left).reshape(-1), lm5 - top_left, lm68 - top_left, big))
        for window in windows(len(track)):
            _, aligned = align([infos[i] for i in window], [crops[i] for i in window])
            clip = torch.as_tensor(np.asarray(aligned), dtype=torch.float32, device=device).permute(3, 0, 1, 2)
            with torch.no_grad():
                logit = classifier(clip.unsqueeze(0).sub(mean).div(std))['final_output']
            scores.append(probability(torch.sigmoid(logit).item()))
    if not scores:  # faces detected but none could be tracked: the burst is unscored, not NaN
        return None, [], frames_with_face
    return float(np.mean(scores)), scores, frames_with_face


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('repo', 'weights', 'detector-weights', 'landmark-weights', 'media'):
        parser.add_argument('--' + name, type=Path, required=True)
    parser.add_argument('--device', default='cpu')
    parser.add_argument('--bursts', type=int, default=4)
    parser.add_argument('--max-seconds', type=float, default=120.)
    args = parser.parse_args(argv)
    if not 1 <= args.bursts <= 16 or not 1 <= args.max_seconds <= 600:
        raise ValueError('bursts must be 1-16 and max-seconds 1-600')
    repo = args.repo.resolve()
    paths = (args.weights, args.detector_weights, args.landmark_weights)
    models = cached(('altfreezing', args.device, *file_key(repo / 'config.py', *paths)),
                    lambda: load_models(repo, *[p.resolve() for p in paths], args.device))
    fps, count, plan, bursts = read_bursts(args.media, args.max_seconds, args.bursts)
    samples, scores = [], []
    for (start, end), frames in zip(plan, bursts):
        if not frames:
            continue
        burst_score, window_scores, with_face = score_burst(frames, models, args.device)
        rate = fps if fps > 0 else 25.
        sample = {'start_time': start / rate, 'end_time': end / rate, 'frames': len(frames),
                  'frames_with_face': with_face, 'windows': len(window_scores)}
        if burst_score is not None:
            sample['fake_probability'] = burst_score
            scores.append(burst_score)
        samples.append(sample)
    scored = [s for s in samples if 'fake_probability' in s]
    return {
        'model_version': 'AltFreezing@' + revision(repo),
        'checkpoint': checkpoint_id(args.weights),
        'fake_probability': sum(scores) / len(scores) if scores else None,
        'max_burst_probability': max(scores) if scores else None,
        'aggregation_method': 'mean_burst_score_v1',
        'samples': samples,
        'coverage': {'mode': 'consecutive_bursts_v1', 'bursts_planned': len(plan), 'bursts_scored': len(scored),
                     'frames_decoded_in_window': count, 'fps': fps, 'clip_size': CLIP},
        'notes': [f'Detector: {checkpoint_id(args.detector_weights)}', f'Landmarks: {checkpoint_id(args.landmark_weights)}',
                  f'Scored {len(scored)} of {len(plan)} bursts of {CLIP} consecutive frames within the first '
                  f'{args.max_seconds:g} s; uncalibrated sigmoid score (authors demo threshold 0.04).',
                  f'Face detection at half resolution when the long edge is at least {HD_EDGE} px.'],
    }


if __name__ == '__main__':
    run(main)
