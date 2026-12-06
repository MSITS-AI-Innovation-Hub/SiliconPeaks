# Model setup

A fresh clone contains the runner code and model documentation, but not weights, upstream source checkouts, credentials, uploaded media, or local Docker images. The default Docker profile, `DEEPTRACE_MODEL_PROFILE=all-models`, builds the `all-models` target of `backend/Dockerfile` with all six detectors; it is also what the EC2 deploy builds. `DEEPTRACE_MODEL_PROFILE=core` builds a smaller image with the three core classifiers. In both, a detector runs only when its screening question is selected.

## What the profile enables

| Check | Task | Configuration |
| --- | --- | --- |
| DeepfakeBench EfficientNet-B4 | Face manipulation | Calibrated `efficientnet_b4-v2` threshold 0.990304 on the top-decile mean of aligned frames; one-second sampling, 120-frame cap |
| Community Forensics ViT-S/16 | Synthetic video | Original frontier checkpoint and release boundary; research adaptation head remains off |
| AASIST | Synthetic audio | Full recording, non-overlapping windows, repeat-padding of final short window |
| CNNDetection ResNet-50 | GAN artifacts (video) | Released blur/JPEG checkpoint; full sampled frames |
| LFCC-LCNN | Vocoder artifacts (audio) | Official ASVspoof 2021 DF weights, full-recording window policy |
| SOFTNet | Supplementary micro-expression intervals | CAS(ME)2 fold s1; opening 30 seconds; coverage/frame-rate requirements apply |
| Review measurements | Supplementary audio/video measurements | Existing `review_signals.py` runner; opening 30 seconds |

These are five independent classifiers plus supplementary checks. SOFTNet does not classify media as fake or infer deception. Unsupported media may cause individual checks to abstain; a silent video cannot exercise audio checks. Enabling a check is distinct from validating its accuracy. Model scores remain uncalibrated advisory signals, and no cross-detector score is produced. See [model semantics and limitations](registry.md) and [validation results](../evaluation/validation-results.md).

## Plan disk space and acquire assets

Docker with Compose **2.24.4 or newer**, Git, and Python 3.9+ are needed for these setup commands. The container uses Python 3.11. Run the readiness checks below after building for your host architecture.

The exact required model/configuration/landmark files total **563,815,130 bytes (about 564 MB)**. Upstream Git clones and Docker/Python dependencies are additional and can occupy several GB. No validation datasets are required to run the app, and cloning this project does not download model files automatically. Inspect the size plan first:

```bash
python3 backend/scripts/verify_all_models.py --plan
```

Source URLs, commits, file sizes, and full SHA-256 values are recorded in [`model-assets.all.json`](../../backend/model-assets.all.json). Read the source/checkpoint terms in [the registry](registry.md); availability online does not itself grant redistribution rights. SOFTNet and its landmark asset have separately documented rights limitations. Share approved asset copies through the team's authorized storage, not Git.

Install the pinned sources and weights for all six detectors from the repository root:

```bash
bash backend/scripts/download_models.sh
bash backend/scripts/download_public_assets.sh models
```

Both scripts also take `core` (AASIST, DeepfakeBench, Community Forensics) or `poc-artifacts` (CNNDetection, ASVspoof 2021 LFCC-LCNN, SOFTNet) to fetch one group. The Effort/Nes2Net research alternatives are separate: `download_models.sh alternatives`. Each source checkout receives a `.deeptrace-revision` marker so images can report the actual pinned revision after Git histories are excluded.

`download_public_assets.sh models` also downloads Community Forensics (`Thermostatic/community-forensics-frontier-detector-2026-08`, revision `16db135220b318d811b207db576d90368980b595`, MIT) from Hugging Face, checks its SHA-256, and saves it at:

```text
backend/models/commfor/frontier.safetensors
backend/models/commfor/config.json
```

Use the hashes in the asset catalog to verify these copies. An arbitrary Community Forensics checkpoint or the adapted research head is not equivalent. The 68-point landmark file is supplied by the pinned SOFTNet source checkout at `vendor/SoftNet-SpotME/Utils/shape_predictor_68_face_landmarks.dat`; it is separate from EfficientNet's 81-point landmark file.

Check the complete all-model asset set before building:

```bash
python3 backend/scripts/verify_all_models.py
```

The verifier checks all nine asset hashes, all five source revisions, and modified tracked source files when Git metadata is available. It reports missing/mismatched inputs rather than substituting another model. It never downloads or analyzes media.

## Configure and build

Set `DEEPTRACE_MODEL_PROFILE` in the Compose env file. On the Mac, set it in `.env` (start from [`.env.example`](../../.env.example) on a fresh checkout, and preserve an existing `.env`). On the AWS host, set it in `infra/ec2/.env` ([deployment/aws-deployment.md](../deployment/aws-deployment.md); use a g5.2xlarge or larger). Replace every credential placeholder; generate a JWT secret with `python3 -c 'import secrets; print(secrets.token_urlsafe(48))'`. Never commit credentials.

```dotenv
DEEPTRACE_MODEL_PROFILE=all-models
```

```bash
docker compose build
docker compose up -d
# AWS host: the image is built by CI (infra/ec2/README.md); set the profile in the deploy job of .github/workflows/ci.yml
```

The `all-models` target extends the `core` stage in the same Dockerfile with pinned torchaudio/TensorFlow/Keras/pandas dependencies and OpenCV contrib (replacing the plain OpenCV package), the optional source files, and the profile's fixed settings: full-recording AASIST, the calibrated face threshold (`default_0_5` rule) with one-second sampling and a 120-frame cap, the four extra runner commands, and per-runner thread caps. A plain `docker build ./backend` still produces the core image. Torch wheels come from the index in `DEEPTRACE_TORCH_INDEX` (`cpu` by default and on the EC2 host, `cu126` for a GPU host), and the same value is used for torchaudio. Allow several GB for Docker images and build cache.

On a GPU host the profile runs on CUDA like the core detectors; the EC2 host is CPU only ([evaluation/instance-benchmark.md](../evaluation/instance-benchmark.md)). GPU inference can differ from CPU in the last floating-point digits, so scores near a decision threshold may land differently; reported thresholds and decision rules were set on CPU runs. See [models/orchestration.md](orchestration.md).

For local use, sign in at http://localhost:3000/signin/ with the employee or administrator account in `.env`. For AWS sign-in and host networking, follow the [deployment guide](../deployment/aws-deployment.md). Keep the existing database, data volume, and media storage settings when switching profiles.

Run readiness checks inside the configured model container:

```bash
docker compose ps
docker compose exec -T backend python scripts/verify_all_models.py --runtime
curl -fsS http://localhost:8000/health
```

The runtime check confirms dependency imports, configured commands, coverage/rule settings, and strict SOFTNet weight loading. It does not analyze demo files or establish accuracy. Check new uploads in the app and inspect every component's coverage and limitations. Docker image rebuilds are needed after changing packaged weights, sources or dependencies.

## AWS configuration

Use the [EC2 guide](../deployment/aws-deployment.md) for GPU, networking, and authentication. The [S3 guide](../deployment/s3-storage.md) covers recordings and playback. Keep credentials, case data, and model files outside Git.
