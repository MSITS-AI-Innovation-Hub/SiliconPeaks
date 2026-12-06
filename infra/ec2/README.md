# EC2 host: images from ECR, automatic updates

The EC2 host (NVIDIA GPU; `g6.xlarge` is the template default) runs no source code. A push to `main` runs the CI/CD workflow
[`ci.yml`](../../.github/workflows/ci.yml): once the backend and frontend tests pass, its `deploy` job builds both
images and pushes them to ECR as `:latest` and `:<commit sha>`. The deploy job runs on `main` only, after the Hub configures its AWS settings and sets `ENABLE_AWS_DEPLOY=true` in repository variables. On the host, a systemd timer pulls every 2 minutes and recreates only
the containers whose image changed.

The all-models backend image includes CNNDetection for GAN-artifact screening. Keep the deployment configuration and model assets from the same repository revision.

## What lives on the host

This folder, copied as is to `/home/ubuntu/infra/`:

| File | Purpose |
| --- | --- |
| `docker-compose.yml` | the production stack: ECR images, ports, volumes (NVIDIA GPU backend; no Postgres: the database is Aurora PostgreSQL Serverless v2) |
| `defaults.env` | non-secret backend defaults; baked into the backend image and synced here by the updater after each pull (the old copy is kept as `defaults.env.previous`) |
| `.env` | from `.env.example`: the image registry (`DEEPTRACE_ECR_REGISTRY`, keeps the account ID out of Git), secrets and per-host settings; never in Git, overrides `defaults.env` |
| `deeptrace-update.sh`, `.service`, `.timer` | the auto-updater, installed into `/usr/local/bin` and `/etc/systemd/system` |

In that folder plain `docker compose up -d`, `ps` and `logs` work with no extra flags.

## One-time AWS setup

| What | Where |
| --- | --- |
| ECR repositories `deeptrace-backend`, `deeptrace-frontend`, lifecycle rule "keep last 10" | ECR |
| GitHub OIDC provider and role `github-deeptrace-deploy` (main branch only; ECR push, `s3:GetObject` on the model tarball) | IAM |
| `backend/models` + `backend/vendor` tarball at `s3://<media-bucket>/ci/model-assets.tgz` (re-upload when weights change) | S3 |
| `AmazonEC2ContainerRegistryReadOnly` on the instance role | IAM |
| Admin console people management: `cognito-idp:ListUsers`, `ListUsersInGroup`, `AdminGetUser`, `AdminCreateUser`, `AdminAddUserToGroup`, `AdminRemoveUserFromGroup`, `AdminEnableUser`, `AdminDisableUser`, `AdminUserGlobalSignOut` on the user pool, for the instance role. Without them the People tab is read-only and names the missing action. | IAM |
| App client OpenID Connect scopes include `aws.cognito.signin.user.admin` (users change their own password and sign out everywhere from Account settings) | Cognito → App client → Login pages |
| Repository variables `AWS_ROLE_ARN`, `AWS_REGION`, `ECR_REGISTRY`, `MODEL_ASSETS_S3_URI`, `NEXT_PUBLIC_API_BASE_URL` | GitHub → Settings → Actions → Variables |

Refresh the model tarball from the repo root on the Mac:

```bash
cd backend && COPYFILE_DISABLE=1 tar czf ~/Desktop/model-assets.tgz models vendor
# upload to s3://<media-bucket>/ci/ in the S3 console, or: aws s3 cp ~/Desktop/model-assets.tgz s3://<media-bucket>/ci/
```

## GPU runtime

Production images use PyTorch CUDA 12.8 (`TORCH_INDEX=cu128`) and the model runners use `DEEPTRACE_DEVICE=cuda`. The host needs a compatible NVIDIA driver and NVIDIA Container Toolkit. Configure the Docker runtime with `sudo nvidia-ctk runtime configure --runtime=docker`, then restart Docker before starting this stack. The backend reserves one NVIDIA GPU; the frontend and media preparation still use CPU resources.

The EC2 defaults enable warm model workers and seven concurrent runner slots. After media preparation, all selected, applicable models and supplementary measurements can start together. Private `.env` overrides take precedence: update an existing `DEEPTRACE_MAX_PARALLEL_RUNNERS=4` to `7` and recreate the backend. Longer media and overlapping screenings still need memory monitoring.

Before deployment, verify `nvidia-smi` on the host and GPU visibility inside the backend container. A private `.env` overrides `defaults.env`; remove any old `DEEPTRACE_DEVICE=cpu` override when migrating. Copy the updated Compose file to the host as well: the image updater syncs `defaults.env`, but does not replace Compose files.

## Host setup (Ubuntu, user `ubuntu`)

From the Mac, in the repository root (`.env` comes along if you keep your filled-in copy in `infra/ec2/`):

```bash
rsync -av -e 'ssh -i <key.pem>' infra/ec2/ ubuntu@<host>:~/infra/
```

On the host:

```bash
sudo apt-get update && sudo apt-get install -y amazon-ecr-credential-helper
mkdir -p ~/.docker && echo '{"credsStore":"ecr-login"}' > ~/.docker/config.json

cd ~/infra
ls .env || cp .env.example .env     # fill it in if new, including DEEPTRACE_ECR_REGISTRY
chmod 600 .env

docker compose config --images                     # the two ECR images
docker compose up -d && docker compose ps          # backend and frontend healthy

sudo install -m 755 deeptrace-update.sh /usr/local/bin/deeptrace-update
sudo cp deeptrace-update.service deeptrace-update.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now deeptrace-update.timer
```

## Operating it

| Task | Command |
| --- | --- |
| Deploy | push to `main`; live about 2 minutes after the *CI/CD* run's *Build and push to ECR* job finishes |
| Rebuild without a push | Actions → *CI/CD* → Run workflow on `main` (tests run first); tick *force* after re-uploading the model tarball or changing `NEXT_PUBLIC_API_BASE_URL` |
| Watch updates | `journalctl -u deeptrace-update -f` |
| Roll back | `sudo systemctl stop deeptrace-update.timer`, then `DEEPTRACE_IMAGE_TAG=<commit sha> docker compose up -d` |
| `defaults.env` changed | nothing: push to `main`; the updater copies it from the new backend image and recreates the backend |
| Rest of this folder changed | run the same `rsync`, then `docker compose up -d`; the update script itself also needs `sudo install -m 755 deeptrace-update.sh /usr/local/bin/deeptrace-update` |
| Pause auto-updates | `sudo systemctl stop deeptrace-update.timer` |
