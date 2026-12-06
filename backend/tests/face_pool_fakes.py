"""Picklable fake aligner for tests/test_face_pool.py (no dlib, cv2 or checkpoints).

A frame file holds "<faces> <alignable> <delay>". The fake detector returns that many faces for the
source frame and one face for the crop when alignable, mirroring DeepfakeBench's two detector calls.
"""
import time
from pathlib import Path


class FakeDetector:
    def __call__(self, image, upsample=1):
        if isinstance(image, tuple):  # the aligned crop
            return ["crop-face"]
        return ["face"] * image["faces"]


class FakeAligner:
    def __init__(self, tag):
        self.detector = FakeDetector()
        self.tag = tag  # which process built it; must not influence the output

    def read(self, path):
        text = Path(path).read_text().split()
        if text[0] == "unreadable":
            return None
        return {"faces": int(text[0]), "alignable": text[1] == "1", "delay": float(text[2]), "name": Path(path).stem}

    def align(self, tracker, image):
        time.sleep(image["delay"])  # later frames finish first in the pool
        faces = tracker(image, 1)
        if not faces or not image["alignable"]:
            return None
        crop = ("crop", image["name"], len(faces))
        tracker(crop, 1)
        return crop


def build_fake_aligner(tag):
    return FakeAligner(tag)
