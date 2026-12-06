# Screening pipeline

DeepTrace screens uploaded recordings for signals that warrant review. It stores each detector's result, sampling coverage, and decision rule with the case. A flagged result calls for investigator review.

## Media preparation

The API calculates the file's SHA-256 hash and reads its metadata. For video, FFmpeg samples one frame per second by default, up to 120 frames. It extracts audio as mono 16 kHz PCM when an audio track is present. Each detector processes the inputs it can use.

## Detector rules

| Detector | Scoring and review rule |
| --- | --- |
| EfficientNet-B4 | Compose uses the calibrated threshold `0.990304` (`efficientnet_b4-v2`): the video is flagged when the mean of its top 10% aligned-frame scores reaches it. The reported score is the mean of the aligned frames. |
| Community Forensics | Scores whole frames against the checkpoint's release boundary. The detector flags the file when the frame mean reaches the calibrated threshold `0.70` (images and video frames). |
| AASIST | The core profile scores the opening window. The all-model profile scores the full recording in separate windows and flags it when the mean of its top 10% windows reaches the calibrated threshold `0.969695` (`aasist_full-v2`, audio files and video soundtracks). |
| CNNDetection | The all-model profile flags whole-frame results when the mean reaches 0.5. |
| LFCC-LCNN | The all-model profile flags the recording when the mean of its top 10% windows reaches the calibrated threshold `0.999262` (`lfcc_lcnn_full-v2`, audio files and video soundtracks). |
| SOFTNet | Records candidate micro-expression intervals for review. It produces no manipulation classification. |

The calibrated EfficientNet threshold applies only with the pinned checkpoint and model version; otherwise the 0.5 any-frame rule applies. It is the 5%-false-alarm point on the FF++ c23 validation split (5.7% on held-out sources, 74% recall), not a DPS-validated threshold. Set `DEEPTRACE_EFFICIENTNET_DECISION_RULE=ffpp_c23_kaggle_v1` in the Compose env file to roll back to the earlier any-frame rule `0.9967585206031799`.

## Cases and reports

The workflow database records findings, analyst dispositions, report revisions, and review history. It retains the thresholds used for each case. Screenings run with the current configuration.

Recordings use either instance storage or S3, depending on the deployment. See [S3 storage](deployment/s3-storage.md), the [model registry](models/registry.md), and [validation results](evaluation/validation-results.md).
