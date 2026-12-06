# Data notes

This repository does not include real data. Any included datasets are placeholder samples or illustrative only.

## What is included

| Path | Contents |
| --- | --- |
| `backend/experiments/*.example.csv`, `*.example.json` | Manifest schemas with placeholder rows |
| `backend/forensics_reference/*.json` | Container-structure fingerprints from synthetic FFmpeg test patterns. No media bytes or metadata values |
| `backend/calibrations/` | Fitted calibration parameters and dataset counts. No per-file records |
| `docs/evaluation/benchmarks/*.json` | Instance timing results. No media |
| `backend/tests/fixtures/` | Hand-written JSON case fixtures with placeholder values. No media |

## What is omitted

- **All media.** No uploaded recordings, test videos, or audio clips are committed. Fresh installations start with empty case and report lists.
- **Model weights and upstream source checkouts.** Download them with the scripts in [setup.md](setup.md).
- **Validation media and per-file results.** The archives behind [evaluation/validation-results.md](evaluation/validation-results.md) are kept outside Git. Only the sanitized summary and archive hashes are published.
- **Credentials.** Only `*.example` env files with placeholders are committed.

## Public datasets used for development

Validation and calibration used public research datasets only: FaceForensics++ (c23), ASVspoof 2019 LA and 2021 DF, MSVD, CompEval, and generated video samples (Sora, Veo 3). Each has its own access terms. A team reproducing the results must get these datasets from their original sources under those terms. The manifest schemas show the expected columns.

## Agency data

No Mississippi DPS case data, recordings, or records were used to build or test DeepTrace. The app tells users to upload only public or synthesized recordings, but it cannot verify that. Do not upload real case evidence to this PoC.
