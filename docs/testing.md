# Testing and validation

DeepTrace was checked in two ways: automated software tests, which anyone can run, and detector validation on small labeled public datasets, which cannot be re-run from this repository because the media is not published.

## Automated tests

```sh
(cd backend && python -m pytest tests -q)
(cd frontend && npm ci && npm test && npm run typecheck && npm run build)
```

The backend tests need `backend/requirements-dev.txt` installed (Python 3.11+). They do not need model weights; detector runners are exercised through their JSON contract. Both suites run on every push and pull request in `.github/workflows/ci.yml`; on `main`, its deploy job runs only after both pass and the repository has explicitly enabled AWS deployment.

Result at closeout (December 2, 2026):

| Suite | Result |
| --- | --- |
| Backend (pytest) | 496 passed, 5 skipped |
| Frontend (Vitest) | 179 passed in 22 files |

Handoff verification (December 2026, Python 3.12 / Node 22.22.2): **506 backend tests passed, 5 skipped; 185 frontend tests passed in 22 files**. Python compilation, frontend type checking, the production build and local Compose configuration validation passed. These checks do not require model weights and do not rerun the historical media benchmarks.

The backend tests cover the API, auth and roles, case workflow and report revisions, storage (local and S3), detector adapters, calibration, forensics, and the case assistant. The frontend tests cover sign-in, screening, the analysis workspace, officer summary, report review and PDF export, the admin console, and score and calibration formatting.

Readiness checks for a built environment:

```sh
python3 backend/scripts/verify_all_models.py          # asset hashes and source revisions
```

## Detector validation

### Independent audio and face benchmarks

| Check | Test files | Accuracy | False alarms on genuine files |
| --- | --- | ---: | ---: |
| AASIST audio, original first-window protocol | 200 audio clips | **96.5% (193/200)** | 0/100 (0%) |
| EfficientNet-B4 face, development-selected rule | 80 videos | **93.75% (75/80)** | 1/40 (2.5%) |

These earlier runs used separate test sets from the full-app evaluation below. Their saved archive references and protocols are recorded in [validation results](evaluation/validation-results.md#earlier-independent-archive-references).

### Full-app test subsets

Each detector was scored on its own matching labeled task, using public data only. Summary:

| Check | Test files | Accuracy | False alarms | Recall |
| --- | --- | ---: | ---: | ---: |
| EfficientNet-B4 face manipulation | 10 genuine + 10 manipulated | 90.0% | 0/10 | 8/10 |
| Community Forensics synthetic video (original head) | 8 + 8 | 87.5% | 0/8 | 6/8 |
| Community Forensics synthetic video (adapted head) | Same 16 videos | 100% (16/16) | 0/8 | 8/8 |
| AASIST synthetic audio, full recording | 9 genuine + 12 spoof | 95.24% | 1/9 | 12/12 |
| LFCC-LCNN vocoder artifacts | Same 21 | 85.71% | 1/9 | 10/12 |
| CNNDetection GAN artifacts | 8 + 8 | 50.0% | 0/8 | 0/8 |

Full-app adaptation completed 49 assessments: 28 videos and 21 audio clips. It returned 46 correct assessments (93.9%) and one false alarm among 19 completed genuine assessments (5.26%).

Whole app, all five detectors, 57 held-out files: 80.70% accuracy when incomplete files count as wrong (46/57), 3.70% false alarms on genuine recordings (1/27). The project's targets were at least 85% accuracy and under 10% false alarms. The false-alarm target was met on this small test; the accuracy target was not.

The adapted Community Forensics scene head reached 16/16 (0/8 false alarms, 8/8 recall) on the same small held-out subset, but both Docker profiles use the original checkpoint. These results used each detector's 0.5 boundary, or the face rule. Image and audio-file results now use the calibrated thresholds below, so their false-alarm and recall figures no longer match the deployed rule exactly.

Community Forensics now uses the separately calibrated 0.70 threshold supplied by the project owner. The archived benchmark metrics describe their original tested rules and have not been recomputed for this operating point.

### Calibrated confidence

Calibration fits each model on large public benchmarks. It turns the raw score into an estimated probability with a 95% range and an evidence-strength label (ENFSI 2015 scale), and it picks the threshold that keeps false alarms at about 5%. Scores themselves are unchanged. A calibration applies only to the media type, model version and checkpoint it was fitted on. Everywhere else, results show "Not available" and keep the 0.5 boundary.

| Check | Calibration data | Applies to | Flag rule where calibrated |
| --- | --- | --- | --- |
| EfficientNet-B4 face manipulation | FF++ c23 validation split, 840 videos | Videos | Top-10% frame mean ≥ 0.990 |
| Community Forensics synthetic image/video | Separate calibration supplied by the project owner | Images and video frames | Mean ≥ 0.70 |
| CNNDetection GAN artifacts (image) | Same images | Still images | Mean ≥ 0.5 (unchanged) |
| AASIST synthetic audio, full-recording profile | ASVspoof 2019 LA dev, 24,844 clips | Audio files | Top-10% window mean ≥ 0.970 |
| LFCC-LCNN vocoder artifacts (audio) | Same clips | Audio files | Top-10% window mean ≥ 0.99926 |

On the 840 FF++ validation videos, the face rule flags 5.0% of genuine videos and catches 71.9% of manipulated ones.

Full splits, provenance, and audit notes: [evaluation/validation-results.md](evaluation/validation-results.md). Benchmark and calibration code: `backend/experiments/`. Instance timing: [evaluation/instance-benchmark.md](evaluation/instance-benchmark.md) and `docs/evaluation/benchmarks/`.

## What was not validated

- Performance on real DPS recordings. No agency data was used.
- SOFTNet and the descriptive review measurements as manipulation classifiers. A runner for this test is ready (`backend/experiments/measurement_validation.py`); it has not been run on a labeled dataset yet.
- Report completion and processing time across every supported format and failure case.
- Formal review of report wording against LEVA or SWGDE guidance.
