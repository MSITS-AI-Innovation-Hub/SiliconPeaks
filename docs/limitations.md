# Limitations and disclaimer

## Disclaimer

This repository contains code and supporting materials developed as part of a Mississippi Artificial Intelligence Innovation Hub Proof of Concept project. The contents are provided for prototype demonstration purposes. They are not production ready by default and may include simplified workflows, incomplete security guardrails, placeholder integrations, or reduced controls appropriate only for a Proof-of-Concept environment.

Do not use this repository with production data or in production environments without additional architecture, security, privacy, testing, and stakeholder review.

## Not an authenticity determination

DeepTrace screens recordings for signals that call for review. It does not decide whether a recording is authentic. A flag means "look closer," not "fake." No flag does not mean "genuine." Each detector reports its own score and coverage; there is no combined score.

## Accuracy

- Validation used small public test sets (16 to 57 files per check). The whole-app accuracy target of 85% was **not** met (80.70%, 46/57). See [testing.md](testing.md).
- No detector was tested on real DPS recordings. Performance on agency media is unknown.
- CNNDetection caught none of the generated test videos (0/8).
- The face check misses some face-swap methods (two FaceShifter test videos) and cannot score videos where it finds no usable face.
- Calibrated thresholds apply only to the media type, model version, and checkpoint they were fitted on. Everywhere else, the uncalibrated 0.5 boundary applies.
- SOFTNet and the review measurements are supplementary. They are not validated manipulation classifiers.

## Scope gaps

These items from the PoC scope were not done or were only partly done:

- Formal review against LEVA and SWGDE guidance
- Chain of custody, evidence-management integration, and court admissibility (out of scope)
- Live-stream analysis (out of scope)
- Generator or vocoder attribution (not claimed)
- Agency acceptance testing

## Engineering limits

- Uploads are capped at 100 MB. Supported formats: MP4, MOV, AVI, MP3, WAV, M4A.
- Screening jobs live in the API's memory. A restart loses unfinished jobs, and the API runs as a single process.
- Two persistence stores (a legacy SQLite report store and the workflow database) and no real schema migrations. See [architecture.md](architecture.md#known-architectural-debt).
- The sandbox runs on one EC2 host with no high availability or autoscaling.
- Some model checkpoints carry non-commercial or unclear licenses (DeepfakeBench CC BY-NC 4.0, CNNDetection CC BY-NC-SA 4.0, SOFTNet unstated). Review them before any reuse. See [models/registry.md](models/registry.md).

## Security guardrails needed before any real use

- Security review of authentication, role checks, and Cognito configuration
- Encryption, retention, and access-logging policy for stored media and reports
- Durable job queue and audit-log retention
- Privacy review of the optional case assistant, which can send case details to Amazon Bedrock or Google Gemini
- Penetration testing of the upload path (FFmpeg and ExifTool parse untrusted files)
- TLS between CloudFront and the host. Viewers use HTTPS, but CloudFront reaches the host over plain HTTP on ports 3000 and 8000, limited to CloudFront's address ranges
- Removing SSH in favor of SSM Session Manager
