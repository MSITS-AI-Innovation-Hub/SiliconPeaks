# <img src="docs/images/deeptrace-icon.svg" alt="DeepTrace icon" width="38" align="top"> DeepTrace

## Overview

> AI-assisted deepfake screening for audio, video and images, built for the **Mississippi Department of Public Safety** in partnership with the Mississippi AI Innovation Hub.

This repository contains the code and documentation for a Mississippi AI Innovation Hub Proof of Concept focused on screening audio, video and image evidence for signs of AI manipulation. The PoC was developed to explore whether pretrained deepfake detectors could help DPS investigators decide which files need closer expert review. The project demonstrates feasibility within a limited prototype environment and is not a production-ready solution.

---

## Agency Problem

DPS personnel review body camera footage, surveillance recordings, interviews and other digital evidence in criminal cases. They rely on manual inspection and referrals to outside forensic specialists, which is slow and can be inconsistent. AI-generated deepfakes add a new challenge: investigators need a way to tell which files deserve closer expert review.

---

## PoC Scope and Demonstrated Capabilities

| Capability | Status |
|---|---|
| Upload audio (MP3, WAV, M4A), video (MP4, MOV, AVI) or images (JPG, PNG, WebP) and view results | Demonstrated |
| Detect face swaps, AI-generated video and images, and fake voices | Demonstrated |
| Extra detectors for GAN and voice-synthesis artifacts | Demonstrated |
| Independent model scores and flagged timestamps | Demonstrated |
| File checks: hash, structure and Content Credentials | Demonstrated |
| Plain-language summary for investigators | Demonstrated |
| PDF report following SWGDE guidance, with sign-off lines | Demonstrated |
| Runs on AWS, set up with Terraform | Demonstrated |

Each detector gives its own score. DeepTrace never merges them into one verdict and does not decide whether a file is real.

---

## Architecture Overview

![DeepTrace architecture on AWS: CloudFront, two Docker containers on EC2, Aurora, S3, Cognito, Bedrock and SES, with GitHub Actions pushing both images to ECR](docs/images/architecture.png)

**How it runs.** The investigator signs in with Cognito and reaches the app through CloudFront, which sends pages to the frontend container and `/v1` API calls to the backend container. Both containers run with Docker Compose on one NVIDIA GPU EC2 host. The Terraform template defaults to `g6.xlarge`; the CUDA 12.8 image also supports G7 Blackwell hosts. The diagram shows the G6 reference layout. The backend prepares media with FFmpeg, runs each selected detector as its own process, stores cases in Aurora PostgreSQL and media in S3, and uses Bedrock for the optional case assistant and SES for email. Each detector reports its own score.

**How it deploys.** A push runs one GitHub Actions CI/CD workflow ([ci.yml](.github/workflows/ci.yml)): the tests, then, only if they pass, only on `main`, and when `ENABLE_AWS_DEPLOY=true` is configured, a deploy job that builds the frontend and backend images and pushes both to ECR. A timer on the EC2 host checks ECR every two minutes, pulls whichever image changed, and restarts its container. Terraform creates all the AWS resources ([infra/](infra/)). Locally, the same two containers plus PostgreSQL run with `docker compose up`.

| Layer | Technology |
|---|---|
| Frontend | Next.js 16, React 19, TypeScript |
| Backend | FastAPI, Python 3.11, SQLAlchemy |
| Detectors | EfficientNet-B4, Community Forensics, AASIST, CNNDetection, LFCC-LCNN, SOFTNet |
| Infrastructure | Terraform, Docker Compose on EC2 `g6.xlarge`, ECR, CloudFront, GitHub Actions |

Details: [architecture.md](docs/architecture.md) · [pipeline.md](docs/pipeline.md) · [models/registry.md](docs/models/registry.md)

---

## Repository Structure

```
deeptrace/
├── frontend/        # Next.js app: screening, case workspace, reports
├── backend/
│   ├── deeptrace/   # FastAPI app, workflow, storage, detector adapters
│   ├── scripts/     # Model runners, downloads, readiness checks
│   ├── experiments/ # Benchmark and calibration code
│   └── tests/
├── infra/           # Terraform and EC2 deployment
├── docs/            # Setup, architecture, testing, data, limitations
└── demos/           # Screenshots (see demos/README.md)
```

Full documentation index: [docs/README.md](docs/README.md). Official repository handoff: [docs/handoff.md](docs/handoff.md).

---

## Setup

Requires Docker (Compose 2.24.4+), Git, curl and Python 3.9+. See [setup.md](docs/setup.md) for full instructions and AWS deployment.

```bash
git clone https://github.com/MSITS-AI-Innovation-Hub/SiliconPeaks.git
cd SiliconPeaks
cp .env.example .env        # set the sign-in and JWT placeholders
bash backend/scripts/download_models.sh
bash backend/scripts/download_public_assets.sh models
docker compose up -d --build
```

This downloads all six detectors (about 470 MB of weights). Each detector runs only when its screening question is selected. The app runs at `http://localhost:3000`.

---

## Configuration

Copy `.env.example` to `.env`. Key variables:

| Variable | Purpose |
|---|---|
| `DEEPTRACE_EMPLOYEE_*` / `DEEPTRACE_ADMIN_*` | Local investigator and admin accounts |
| `DEEPTRACE_JWT_SECRET` | Session signing key |
| `DEEPTRACE_MODEL_PROFILE` | `all-models` (default) or `core` for a smaller image |
| `DEEPTRACE_STORAGE_BACKEND` | `local` or `s3` |

Never commit real credentials. On AWS, the instance role supplies access; see [setup.md](docs/setup.md#configuration).

---

## Data Notes

This repository does not include real data. No DPS records or recordings were used. Validation used public research datasets (FaceForensics++, ASVspoof, CompEval and others), which are not redistributed here. See [data-notes.md](docs/data-notes.md).

---

## Usage

1. Sign in and open **Screening**.
2. Choose **Audio**, **Video** or **Image**, pick the questions to screen for, and upload a file.
3. Review each detector's result, the forensic checks and flagged timestamps in the case workspace.
4. Write your assessment and create the report, then export it as PDF.

---

## Demo

| | |
|---|---|
| ![Choose screening questions and upload](demos/screenshots/new-analysis.png) | ![Screening results in the case workspace](demos/screenshots/screening-results.png) |
| Upload and choose screening questions | Results in the case workspace |
| ![Case assistant](demos/screenshots/case-assistant.png) | ![Detector technical details](demos/screenshots/technical-details.png) |
| Case assistant | Detector technical details |
| ![Case assistant describing the frame at the playhead](demos/screenshots/frame-description.png) | ![Case assistant explaining a detector score at a frame](demos/screenshots/why-this-frame-score.png) |
| Frame description at the playhead | Why a frame scored the way it did |

The gallery contains public/synthetic demo media; screenshots exposing account lists, email headers or named report records are omitted from this release. See [reporting guidance](docs/reporting-guidance.md) for report structure.

Screenshots, from the homepage to the admin console: [demos/README.md](demos/README.md).

---

## Testing and Evaluation

```bash
(cd backend && python -m pytest tests -q)
(cd frontend && npm ci && npm test)
```

Handoff checks: **506 backend tests passed (5 skipped)** and **185 frontend tests passed**. Frontend type checking and production build also passed. These software checks do not rerun the model benchmarks below.

Detector results on public labeled data:

| Evaluation | Test files | Accuracy | False alarms on genuine files |
|---|---|---:|---:|
| AASIST audio benchmark (first-window protocol) | 200 audio clips | **96.5% (193/200)** | 0/100 (0%) |
| EfficientNet-B4 face benchmark | 80 videos | **93.75% (75/80)** | 1/40 (2.5%) |
| Community Forensics, original scene head | 16 videos | **87.5% (14/16)** | 0/8 (0%) |
| Community Forensics, adapted scene head | Same 16 videos | **100% (16/16)** | 0/8 (0%) |
| LFCC-LCNN vocoder check | 21 audio clips | **85.71% (18/21)** | 1/9 (11.11%) |
| Full-app adaptation, completed assessments | 28 videos + 21 audio clips | **93.9% (46/49)** | 1/19 (5.26%) |

The audio and face benchmarks are separate runs from the full-app evaluation. Both scene heads used the same 16-video test set; the adapted head is a research candidate. Full-app false alarms are counted among completed genuine assessments.

Community Forensics uses a **calibrated threshold of 0.70** for the mean score across sampled video frames or a single image.

Full results and calibration: [testing.md](docs/testing.md).

---

## Limitations

Developed within a limited timeline and controlled environment. Not tested on DPS recordings. Accuracy varies by detector, dataset, threshold and completion coverage; the full-app 93.9% figure covers 49 completed assessments out of 57 submitted files. The deployment is single-host, with screening jobs held in memory. Some model checkpoints have non-commercial licenses. See [limitations.md](docs/limitations.md).

---

## Disclaimer

This repository contains code and supporting materials developed as part of a Mississippi Artificial Intelligence Innovation Hub Proof of Concept project. The contents are provided for prototype demonstration purposes. They are not production ready by default and may include simplified workflows, incomplete security guardrails, placeholder integrations, or reduced controls appropriate only for a Proof-of-Concept environment.

**This software should not be used with production data or in production environments without additional architecture, security, privacy, testing, and stakeholder review.** Results are advisory: a low score does not establish authenticity, and a high score does not prove manipulation.

---

## License

MIT License — see [LICENSE](LICENSE).

Third-party models are not covered by this license. Model weights and upstream code are downloaded separately and keep their own terms, some non-commercial (for example DeepfakeBench CC BY-NC 4.0 and CNNDetection CC BY-NC-SA 4.0). See [models/registry.md](docs/models/registry.md) before using or redistributing any model.

---

## Contributing

Contributions from future teams are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, checks and commit conventions.

---

## Contributors

- Dol Raj Bashyal — Application & Cloud Integration
- Krish Karki — Audio Analysis & Evaluation
- Tarbi Pyakurel — Video Analysis & ML Evaluation

Team Silicon Peaks, University of Southern Mississippi. Developed in partnership with the **Mississippi AI Innovation Hub** and the **Mississippi Department of Public Safety**.
