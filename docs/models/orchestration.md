# Model orchestration: parallel detectors, warm workers, GPU

How `/v1/analyze` runs its detectors, the two settings that make it faster, and the recommended AWS host. Model semantics (preprocessing, class orientation, score transforms, aggregation, thresholds) are unchanged by everything here. See [models/registry.md](registry.md).

## Settings

| Setting | Default | Effect |
| --- | --- | --- |
| `DEEPTRACE_MAX_PARALLEL_RUNNERS` | `1` | Independent detector jobs run concurrently, up to this many at once (1 to 16). `1` runs them one after another, as before. |
| `DEEPTRACE_MODEL_WORKERS` | `false` | Each runner script is served by a long-lived worker process that keeps its model loaded, instead of a new process per upload. |
| `DEEPTRACE_FACE_DETECT_WORKERS` | `1` | Processes used by the EfficientNet-B4 runner for per-frame dlib face detection and alignment (1 to 32). `1` is the previous sequential path. See below. |
| `DEEPTRACE_DEVICE` / `DEEPTRACE_TORCH_INDEX` | `cpu` | Existing GPU switch (`cuda` / `cu126`). See [models/all-models-setup.md](all-models-setup.md#optional-nvidia-gpu-build). |

Both settings default to the previous behaviour. [`.env.example`](../../infra/ec2/.env.example) turns them on for the EC2 host (`true`, `7`); [`.env.example`](../../.env.example) leaves them off for the Mac.

## What runs in parallel

After `prepare_video` has extracted frames and audio, these jobs are independent and run concurrently (`api.py::_run_jobs`):

- the face detector (EfficientNet-B4 or Effort) and the whole-frame detector (Community Forensics), which read the frames directory;
- the audio detector (AASIST or Nes2Net), which reads the extracted WAV;
- the opt-in GAN-artifact and vocoder-artifact detectors;
- supplementary review measurements and micro-expression spotting.

The EC2 stack uses seven concurrent slots: five classifier jobs, SOFTNet interval spotting, and supplementary measurements. Only selected, applicable jobs run. The non-AI forensic panel runs separately. This limit applies after media preparation; it does not make preprocessing or every model operation use the GPU.

Each job still produces its own `ComponentResult` or review checks. Results are collected in the original report order, and nothing is combined across detectors. Media probing and frame extraction stay sequential because every job depends on them.

On a CPU-only host, concurrency mostly shares the same cores. Keep the value low and cap per-runner threads (`OMP_NUM_THREADS` and related settings, as the `all-models` image target in `backend/Dockerfile` does). The real gains come from the GPU and from warm workers.

## Parallel face detection (EfficientNet-B4)

dlib face detection and alignment run on the CPU, one frame at a time: about 0.8 s per 720p frame, which was most of a warm request. `DEEPTRACE_FACE_DETECT_WORKERS=N` (N > 1) spreads only that step over a process pool (`scripts/inference/face_pool.py`). The adapter then appends `--face-detect-workers N` to the runner command; with the default `1` the command and behaviour are unchanged.

- Both paths run the same per-frame function (`face_pool.align_frame`: `cv2.imread`, then DeepfakeBench `extract_aligned_face_dlib`, or `face_geometry.align_face` with `--explain`). Results come back in frame order (`map`), so crops, frame order, coverage counts and scores are identical. Scoring stays sequential in the runner. Preprocessing, the 1 s interval, `max_frames=120`, orientation, thresholds and aggregation are unchanged.
- dlib detectors and predictors are not picklable, so each pool process builds its own from the landmarks file. Pools use `spawn` (forking a process with torch/OpenMP loaded can deadlock).
- Coverage: each frame gets its own `FaceCoverageTracker`; the runner merges the counts in frame order with `record_frame`, giving the same `coverage` as the sequential loop.
- Warm workers keep their pool between requests (keyed on worker count, repo and the landmarks file's size and mtime). A crashed pool is discarded and rebuilt on the next request; the request itself fails closed as a runner error.
- Threads: pool processes inherit the runner's `OMP_NUM_THREADS` and related caps and run OpenCV single-threaded, so N workers use about N cores. The pool is capped at `os.cpu_count()`. On a 4-vCPU host with parallel detectors, keep N at 2–3 so detection does not starve the other runners.
- Memory: each pool process loads the 81-point shape predictor (about 20 MB) and holds one decoded frame at a time.

Verification: `tests/test_face_pool.py` checks that the pool and the sequential path return identical crops, order and merged coverage, using a fake detector. Before enabling it on a host, compare one file's EfficientNet `samples` and `coverage` with `N=1` and `N>1`; they must match exactly.

## Warm workers

Without workers, every detector call starts Python, imports torch, builds the model, loads and hashes the checkpoint, scores the input and exits. With `DEEPTRACE_MODEL_WORKERS=true`:

```text
adapter ──run_command()──▶ analyzers/runner.py ──Unix socket──▶ scripts/inference/worker.py (model venv)
                                   │                                    │ calls the same runner main(argv)
                                   └─ fallback: one-shot subprocess     └─ models cached by common.cached()
```

- `analyzers/runner.py` recognises commands of the form `<python> <dir>/<runner>.py ...` where `<dir>` also contains `worker.py`. It starts one worker per (interpreter, script) on first use, from the same interpreter as the configured command, so the API process still never imports torch.
- The worker calls the runner's own `main(argv)` and returns its JSON unchanged. Runners wrap model construction in `common.cached(key, load)`. Keys include the device and each weight file's path, size and modification time, so a replaced checkpoint is reloaded and its `checkpoint_id` is recomputed. `checkpoint_id()` and `revision()` are cached the same way.
- A worker serves one request at a time. Different detectors use different workers, so they run concurrently.
- A runner error is reported to the adapter as a failed subprocess, and the adapter fails closed with the same diagnostic. A timeout kills the worker. If a worker cannot start, refuses a connection or dies mid-request, it is stopped and that request runs once as an ordinary subprocess. The next request starts a fresh worker.
- Workers exit when the API process exits, so no orphaned process keeps holding GPU memory.
- The first upload after the API starts pays the model-loading cost once. Later uploads skip it.

Memory: each worker keeps its model resident. On a GPU, each also holds its own CUDA context, typically several hundred MB. The default stack runs 3 workers (face, whole-frame, audio). The all-model profile runs up to 7.

### Rules for runner authors

- `main(argv=None)` must call `parser.parse_args(argv)`. `tests/test_model_workers.py` enforces this.
- Put model and checkpoint loading inside `cached(...)`, and key it on every input that changes the loaded object (`file_key(...)` for files, plus device and repo).
- Cached objects must stay read-only. Create per-request state (for example `FaceCoverageTracker`) fresh on every call.
- Use `add_sys_path()` rather than `sys.path.insert`, and make any global monkey-patch idempotent (see `lfcc_compat.install`).

## Recommended AWS host

**c7a.2xlarge, CPU only** (AMD, 8 cores, 16 GiB, ~$0.41/h). In the [November 2026 benchmark](../evaluation/instance-benchmark.md) it ran the all-models profile in 19.0 s per short clip with warm workers. The team's former g5.xlarge took 21.9 s at ~$1.01/h. The pipeline is CPU-bound even on a GPU: the review measurements and dlib face detection run on the CPU either way. Avoid Intel c7i/m7i for this image: they were 1.7-2× slower than c7a.

GPU instances remain an option if the model mix changes. Prices are approximate us-east-1 on-demand rates from November 2026; check them in the AWS console, because they vary by region.

| Instance | GPU | vCPU / RAM | ~On-demand | Use it for |
| --- | --- | --- | --- | --- |
| **g6.xlarge** (recommended start) | NVIDIA L4, 24 GB | 4 / 16 GiB | ~$0.80/h | EC2 stack with warm workers and `DEEPTRACE_MAX_PARALLEL_RUNNERS=7`; monitor system RAM for longer media |
| g6.2xlarge | NVIDIA L4, 24 GB | 8 / 32 GiB | check console | All-model profile, or if dlib face detection and FFmpeg (CPU-bound) dominate the profile |
| g4dn.xlarge | NVIDIA T4, 16 GB | 4 / 16 GiB | ~$0.53/h | Cheapest option. Older GPU with less memory; use `DEEPTRACE_MAX_PARALLEL_RUNNERS=3` |
| g5.xlarge (team's host until November 2026) | NVIDIA A10G, 24 GB | 4 / 16 GiB | ~$1.01/h | Default stack with `DEEPTRACE_MAX_PARALLEL_RUNNERS=4`. Use g5.2xlarge for the all-model profile |

Why g6.xlarge: 24 GB of GPU memory fits every default model as a warm worker with room to spare, the L4 is a current inference GPU, and it costs less than the g5. The deployed g6.xlarge completed all seven jobs together on a short synthetic fixture. Longer media and overlapping uploads can use more system RAM; monitor memory before increasing workload, and use a larger host if needed.

Keeping cost down:

- **Stop the instance when it is not in use.** You pay for the EBS volume only. Warm workers reload once on the next upload.
- **Spot instances** cost roughly half, but AWS can reclaim them. That is acceptable for demos, not for a shared review session.
- **Use a 100 GB gp3 root volume.** The CUDA image, model checkpoints and Docker build cache need the space.

### Setup

The deployment runbook for the team's c7a.2xlarge (quota, AMI, IAM role, S3, Bedrock, `infra/ec2/.env`, verification) is [deployment/aws-deployment.md](../deployment/aws-deployment.md). The host runs [infra/ec2/docker-compose.yml](../../infra/ec2/docker-compose.yml); CI builds the image with `TORCH_INDEX=cpu`, and `defaults.env` sets `DEEPTRACE_DEVICE=cpu`. For a GPU host, switch all three: reserve the GPU in the compose file, build with `TORCH_INDEX=cu126` and `DEEPTRACE_DEVICE=cuda`, and set `DEEPTRACE_DEVICE=cuda`.

### Before relying on GPU scores

Thresholds and decision rules were set on CPU runs, and GPU arithmetic can differ in the last digits. Run several files whose CPU scores you already have, compare each component's `raw_score` and frame scores, and pay particular attention to any score near a threshold. Record the result before using the GPU host for review work.
