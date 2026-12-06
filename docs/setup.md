# Setup and deployment

DeepTrace runs **locally** with Docker Compose or in an **AWS sandbox** on a single EC2 host. It is **partially reproducible**: the app, tests, and both model profiles can be rebuilt from public sources with the download scripts, but the validation results cannot be re-run because the test media is not published (see [data-notes.md](data-notes.md)).

## Prerequisites

| Requirement | Version / notes |
| --- | --- |
| Docker with Compose | Compose 2.24.4 or newer |
| Git, curl | Any recent version |
| Python | 3.9+ for the setup scripts; 3.11+ for backend development (CI uses 3.12) |
| Node.js | 22.22.2 or newer in the supported engine ranges (see `frontend/package.json` and `frontend/.nvmrc`) for frontend development |
| Disk | About 564 MB of model files, plus several GB for upstream clones and Docker images |
| Cloud (sandbox only) | An AWS account with EC2, S3, Bedrock, and Cognito; see [deployment/aws-deployment.md](deployment/aws-deployment.md) |

No GPU is required for the local CPU profile. The AWS deployment uses an NVIDIA GPU host and a CUDA 12.8 image. Terraform defaults to `g6.xlarge`; set `instance_type` explicitly for another supported host.

## Local run

1. Clone and configure:

   ```sh
   git clone https://github.com/MSITS-AI-Innovation-Hub/SiliconPeaks.git
   cd SiliconPeaks
   cp .env.example .env
   ```

   Edit `.env` and replace the `DEEPTRACE_EMPLOYEE_PASSWORD`, `DEEPTRACE_ADMIN_PASSWORD`, and `DEEPTRACE_JWT_SECRET` placeholders. Generate a JWT secret with:

   ```sh
   python3 -c 'import secrets; print(secrets.token_urlsafe(48))'
   ```

2. Get the model assets:

   ```sh
   bash backend/scripts/download_models.sh
   bash backend/scripts/download_public_assets.sh models
   ```

   This fetches the pinned source code and the weights for all six detectors (about 470 MB) and checks each file's SHA-256. The default `all-models` profile uses them all; each detector runs only when its screening question is selected. For a smaller image with only the three core detectors, set `DEEPTRACE_MODEL_PROFILE=core` in `.env`. Details and checksums: [models/all-models-setup.md](models/all-models-setup.md).

3. Build and start:

   ```sh
   docker compose up -d --build
   ```

4. Open <http://localhost:3000/signin/> and sign in with the investigator or administrator account from `.env`. New installations start with empty case and report lists.

### Sample execution path

Upload a public or synthetic audio or video file on the Screening page, choose the Audio or Video tab, and run the screening. When it finishes, open the case workspace to review the detector results and forensic panel, then create the report. From the command line, with a token from sign-in:

```sh
curl -H "Authorization: Bearer $DEEPTRACE_TOKEN" -F "file=@sample.wav" http://localhost:8000/v1/analyze
```

Never upload real case evidence. See [data-notes.md](data-notes.md).

## Configuration

All settings use the `DEEPTRACE_` prefix and are read from environment files. None of them are committed with real values.

| File | Used for |
| --- | --- |
| `.env.example` → `.env` | Local Docker Compose run |
| `backend/.env.example` | Backend run outside Docker |
| `frontend/.env.example` | Frontend run outside Docker (`NEXT_PUBLIC_API_BASE_URL`) |
| `infra/ec2/.env.example` → `infra/ec2/.env` on the host | AWS sandbox: Cognito, S3, Bedrock, Aurora Serverless v2, SES |
| `infra/ec2/defaults.env` | Non-secret sandbox defaults baked into the image |

On AWS, the instance role grants S3 and Bedrock access, so no AWS keys go in any env file.

## AWS sandbox deployment

[`infra/terraform/`](../infra/terraform/README.md) creates every AWS resource the sandbox uses, in a new account, with `terraform apply`. The templates describe the sandbox resources; supply the Hub account, domain, host and repository values before planning a new deployment. After it runs, set up the host and services with these guides, in order:

1. [deployment/aws-deployment.md](deployment/aws-deployment.md): EC2 host, Docker, and the update timer in `infra/ec2/`
2. [deployment/s3-storage.md](deployment/s3-storage.md): media bucket, playback, and retention
3. [deployment/aws-services.md](deployment/aws-services.md): Cognito sign-in, the Aurora Serverless v2 database, and SES
4. [deployment/cloudfront.md](deployment/cloudfront.md): HTTPS origin, using `infra/cloudfront/cloudfront.yaml`

The `deploy` job in `.github/workflows/ci.yml` builds and deploys the images. It reads the model-asset bundle location from the repository variable `MODEL_ASSETS_S3_URI`, which a new team must set up for its own account.

### GitHub Actions variables

`.github/workflows/ci.yml` is one CI/CD workflow. Its test jobs run on every push and pull request. AWS deployment is disabled by default in this repository. Its `deploy` job builds and pushes the images only on `main`, after tests pass, and when the repository variable `ENABLE_AWS_DEPLOY` is set to `true`. Set these under GitHub → Settings → Secrets and variables → Actions → **Variables**. They are not secret: GitHub signs in to AWS through an OIDC role, so no AWS keys are stored in GitHub. Example values:

| Variable | Example | Purpose |
|---|---|---|
| `ENABLE_AWS_DEPLOY` | `true` only after AWS setup | Explicitly enable the deploy job |
| `AWS_ROLE_ARN` | `arn:aws:iam::<account-id>:role/github-deeptrace-deploy` | Role the workflow assumes (OIDC) |
| `AWS_REGION` | `us-east-1` | Region of ECR and S3 |
| `ECR_REGISTRY` | `<account-id>.dkr.ecr.us-east-1.amazonaws.com` | Where images are pushed; same value as `DEEPTRACE_ECR_REGISTRY` on the host |
| `MODEL_ASSETS_S3_URI` | `s3://<bucket>/ci/model-assets.tgz` | Model weights and vendor code baked into the backend image |
| `NEXT_PUBLIC_API_BASE_URL` | `https://deeptrace.example.gov` | Public API address baked into the frontend image |

Leave `ENABLE_AWS_DEPLOY` unset until the other variables and AWS resources are ready. Configure the AWS OIDC trust subject as `repo:MSITS-AI-Innovation-Hub/SiliconPeaks:ref:refs/heads/main`. Then set `ENABLE_AWS_DEPLOY=true`. Without that opt-in, deployment is skipped and software test CI still runs. Repository variables and AWS resources are not copied from the team repository.

## Known setup limitations

- SOFTNet and its landmark file have unresolved redistribution rights ([models/registry.md](models/registry.md)). Do not mirror them publicly.
- Model files must match the hashes in `backend/model-assets.all.json`. Run `python3 backend/scripts/verify_all_models.py` before building; it reports missing or mismatched files.
- Rebuild the Docker images after changing weights, sources, or dependencies.
- Background jobs live in API memory, so restarting the backend during a screening loses that job. The user is asked to try again.
- The default `all-models` image is several GB larger and needs more memory than `core`. Allow at least 16 GB of RAM for the CPU profile; on a smaller machine, set `DEEPTRACE_MODEL_PROFILE=core`.
