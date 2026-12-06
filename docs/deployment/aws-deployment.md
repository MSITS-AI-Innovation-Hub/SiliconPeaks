# Historical CPU deployment reference

> This document records the earlier CPU deployment and its benchmark assumptions. It does not describe the current CUDA release. For the supported GPU deployment, follow [infra/ec2/README.md](../../infra/ec2/README.md), [Terraform setup](../../infra/terraform/README.md) and [the setup guide](../setup.md). Do not use the CPU image or device settings below with the current GPU Compose stack.

How the earlier deployment ran DeepTrace on one CPU-only AWS instance. Use the shared Compose file with [`.env.example`](../../infra/ec2/.env.example) on AWS.

The host was a g5.xlarge GPU instance until November 2026. A benchmark showed the c7a.2xlarge analyzes a video faster (19.0 s against 21.9 s) for about 59% less, because the pipeline is mostly CPU-bound. See [evaluation/instance-benchmark.md](../evaluation/instance-benchmark.md) for the numbers and the GPU alternatives.

```text
EC2 c7a.2xlarge (AMD, 8 cores, 16 GiB)            same AWS account and region
┌───────────────────────────────────────────┐
│ frontend :3000 ─▶ backend :8080 ─▶ postgres │──▶ S3 bucket       recordings (record copy)
│                   └─ model workers (CPU)  │──▶ Bedrock          Nova Lite + Claude Haiku 4.5
└───────────────────────────────────────────┘
        ▲ ports bound to 127.0.0.1; reach them through SSH or SSM port forwarding
```

Case history uses the bundled PostgreSQL database or the Aurora database set in `DEEPTRACE_DATABASE_URL`. The legacy report store stays in the `deeptrace-data` volume. S3 holds recordings and the API caches them locally for playback. The instance role supplies AWS access.

## 1. AWS account preparation (once)

1. **vCPU quota.** The c7a.2xlarge uses 8 vCPUs of *Running On-Demand Standard (A, C, D, H, I, M, R, T, Z) instances*. The default quota usually covers it. A GPU instance needs the separate *G and VT* quota instead.
2. **Bedrock model access.** In the Bedrock console for the deployment region, enable **Amazon Nova Lite** and **Anthropic Claude Haiku 4.5**. Anthropic models require the one-time use-case form.
3. **S3 bucket.** Create it in the same region, with public access blocked, versioning, encryption and the lifecycle rule. Commands are in [deployment/s3-storage.md](s3-storage.md#create-the-bucket).
4. **Instance role** `deeptrace-ec2`, with this policy (replace the bucket name, and the region and account in the profile ARN). Add `AmazonSSMManagedInstanceCore` if you use SSM rather than SSH.

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Sid": "Media",
         "Effect": "Allow",
         "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
         "Resource": "arn:aws:s3:::deeptrace-media-<team-suffix>/deeptrace/*"
       },
       {
         "Sid": "CaseAssistant",
         "Effect": "Allow",
         "Action": "bedrock:InvokeModel",
         "Resource": [
           "arn:aws:bedrock:us-east-1:<account-id>:inference-profile/us.amazon.nova-lite-v1:0",
           "arn:aws:bedrock:us-east-1:<account-id>:inference-profile/us.anthropic.claude-haiku-4-5-20251001-v1:0",
           "arn:aws:bedrock:*::foundation-model/amazon.nova-lite-v1:0",
           "arn:aws:bedrock:*::foundation-model/anthropic.claude-haiku-4-5-20251001-v1:0"
         ]
       }
     ]
   }
   ```

   The `us.` IDs are cross-region inference profiles, so Bedrock may serve a request from another US region. That is why the foundation-model ARNs use `*` for the region. The assistant calls `Converse`, which needs `bedrock:InvokeModel`. Bedrock reads videos over 20 MB by S3 reference with this same role.

## 2. Launch the instance

| Setting | Value |
| --- | --- |
| Type | `c7a.2xlarge`. Prefer AMD c7a: the Intel c7i/m7i were 1.7-2× slower on the same image ([benchmark](../evaluation/instance-benchmark.md)) |
| AMI | Ubuntu 22.04 or 24.04 with Docker and the Compose plugin. The Deep Learning Base GPU AMI also works; its NVIDIA driver simply stays unused |
| Storage | 100 GB gp3 root volume (images with model weights, Docker cache) |
| IAM role | `deeptrace-ec2` |
| Security group | No inbound rules with SSM; otherwise SSH (22) from your IP only. Open 3000-8000 only to CloudFront ([deployment/cloudfront.md](cloudfront.md)), never to the internet. |
| Metadata | IMDSv2 required, **hop limit 2** so containers can reach the instance role |

Set the hop limit on an existing instance with:

```bash
aws ec2 modify-instance-metadata-options --instance-id <id> --http-tokens required --http-put-response-hop-limit 2 --http-endpoint enabled
```

**Moving an existing GPU host to c7a.2xlarge** keeps its volume, Elastic IP and security groups:

1. Make sure the CPU image is in ECR. The `deploy` job in `.github/workflows/ci.yml` builds it on the next push to `main`, or run the *CI/CD* workflow by hand on `main` with *force* ticked.
2. Stop the instance, choose *Actions → Instance settings → Change instance type* → `c7a.2xlarge`, and start it.
3. Copy the updated `infra/ec2` folder to the host (the `rsync` in [infra/ec2/README.md](../../infra/ec2/README.md)), with `DEEPTRACE_DEVICE=cpu` in `infra/ec2/.env`. Then run `docker compose pull && docker compose up -d`.

## 3. Images and host files

The host does not build anything. CI builds both images (model weights included) and pushes them to
ECR; the host holds only the [infra/ec2](../../infra/ec2) folder (its own `docker-compose.yml`, `defaults.env`,
`infra/ec2/.env`), and a systemd timer pulls new images. Set this up with [infra/ec2/README.md](../../infra/ec2/README.md).

For the all-models profile, also run the asset check described in [models/all-models-setup.md](../models/all-models-setup.md).

## 4. Configure `infra/ec2/.env`

```bash
cp .env.example .env    # in the infra/ec2 folder on the host
chmod 600 .env
```

Fill in your bucket, AWS region, Cognito pool and client, and application URLs. Configure Aurora and SES if you use them. For a private employee-login deployment, set `DEEPTRACE_AUTH_MODE=employee`, employee and administrator passwords, and a random JWT secret. See the [AWS services guide](aws-services.md).

The example sets:

- `DEEPTRACE_DEVICE=cpu`, which must match the CPU build in the deploy workflow; the device is baked into the image's detector commands
- `DEEPTRACE_MODEL_WORKERS=true`, `DEEPTRACE_MAX_PARALLEL_RUNNERS=4`, `DEEPTRACE_FACE_DETECT_WORKERS=1` (more face workers were slower on c7a)
- `DEEPTRACE_STORAGE_BACKEND=s3`, `DEEPTRACE_ASSISTANT_PROVIDER=bedrock`
- `DEEPTRACE_DEPLOYMENT_MODE=sandbox`, which refuses to start without auth, rejects auto-login and refuses Gemini

Do not add AWS keys or `AWS_BEARER_TOKEN_BEDROCK`, not even as empty values. Any of them overrides the instance role.

## 5. Run

Run compose commands from `~/infra` on the server. A short alias:

```bash
alias dt='docker compose'   # run from ~/infra
deeptrace-update           # pulls the ECR images and starts the stack
dt ps                      # all three services healthy
```

## 6. Verify

```bash
dt exec backend python -c "import torch; print(torch.__version__)"   # 2.7.1+cpu
dt exec backend python -c "import boto3; print(boto3.client('sts').get_caller_identity()['Arn'])"   # ends in assumed-role/deeptrace-ec2/...
curl -fsS http://localhost:8000/health
```

For an employee-login deployment that binds to loopback, open an SSH tunnel to the same ports and visit http://localhost:3000. Set the frontend API build URL to `http://localhost:8000` and include the browser origin in `DEEPTRACE_FRONTEND_ORIGINS`. For Cognito over HTTPS, follow the [CloudFront guide](cloudfront.md).

```bash
ssh -L 3000:localhost:3000 -L 8000:localhost:8000 ubuntu@<host>
# or: aws ssm start-session --target <instance-id> --document-name AWS-StartPortForwardingSession --parameters '{"portNumber":["3000"],"localPortNumber":["3000"]}'   (and again for 8000)
```

Upload a test file and check:

- `aws s3 ls s3://<bucket>/deeptrace/media/ --recursive` lists it.
- The case assistant answers with video observations, not only "from the case record".
- `dt logs backend` shows the `DEEPTRACE PROFILE` block. On the second upload, `model loading` should be near zero and `TOTAL` should be about 20 s for a short clip.

Thresholds were set on CPU runs, so CPU scores are the reference. If you move back to a GPU host, compare its scores against known CPU results first, as described in [models/orchestration.md](../models/orchestration.md#before-relying-on-gpu-scores).

## Operating it

| Task | Command |
| --- | --- |
| Deploy a new version | Push to `main`; the timer picks it up ([infra/ec2/README.md](../../infra/ec2/README.md)) |
| Logs | `dt logs -f backend` |
| Stop (keeps data) | `dt down`, then stop the instance if needed |
| Back up the workflow DB | Use Aurora automated backups, or run `dt exec -T postgres pg_dump -U deeptrace deeptrace \| gzip > deeptrace-$(date +%F).sql.gz` for bundled PostgreSQL. Back up the legacy report volume separately. |
| Clear the media cache | Safe at any time; see [deployment/s3-storage.md](s3-storage.md#operations) |

`dt down -v` deletes the volumes, including the workflow database. Do not run it in production.

## Sizing and limits

- **All-models profile on c7a.2xlarge:** about 19 s per short clip with warm workers, within 16 GiB of RAM. It even fits a c7i.xlarge (8 GiB, about 43 s), the budget option.
- **Need it faster?** More torch threads do not help, because the CPUs are already saturated. A larger c7a (`c7a.4xlarge`) or a GPU instance are the options; see [evaluation/instance-benchmark.md](../evaluation/instance-benchmark.md).
- **Stop the instance when it is not in use.** You then pay only for the EBS volume.
- See [CloudFront setup](cloudfront.md) for HTTPS and the [AWS services guide](aws-services.md) for Cognito, Aurora, and SES.
