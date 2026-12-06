# EC2 instance benchmark (November 2026)

Why the host is a **c7a.2xlarge** (CPU only) rather than the g5.xlarge GPU instance it replaced. The
deployment steps are in [deployment/aws-deployment.md](../deployment/aws-deployment.md).

## Results

One 13.6 s video (`backend/uploads/real_test.mov`: 14 sampled frames, 13 faces, audio), `all-models`
profile, warm model workers, `DEEPTRACE_MAX_PARALLEL_RUNNERS=4`, one analysis at a time. Every instance was
cloned from the same AMI. "Warm" is the median of the requests after the first.

| Instance | vCPU / RAM | Setup | Warm | ~$/h | ~$/month 24/7 | $ per 1k analyses |
| --- | --- | --- | --- | --- | --- | --- |
| **c7a.2xlarge** (AMD, 8 cores) | 8 / 16 GiB | default (face workers 1) | **19.0 s** | 0.411 | ~300 | **2.17** |
| c7a.2xlarge | 8 / 16 GiB | face workers 4 | 21.6 s | 0.411 | ~300 | 2.47 |
| g5.xlarge (A10G) | 4 / 16 GiB | GPU, default | 21.9 s | 1.006 | ~734 | 6.12 |
| g4dn.xlarge (T4) | 4 / 16 GiB | GPU, default | 28.3 s | 0.526 | ~384 | 4.14 |
| g4dn.xlarge | 4 / 16 GiB | GPU, face workers 4 | 31.8 s | 0.526 | ~384 | 4.64 |
| c7i.2xlarge (Intel) | 8 / 16 GiB | face workers 4 | 32.6 s | 0.357 | ~261 | 3.24 |
| c7i.2xlarge | 8 / 16 GiB | default | 38.1 s | 0.357 | ~261 | 3.78 |
| m7i.2xlarge (Intel) | 8 / 32 GiB | default | 38.7 s | 0.403 | ~294 | 4.33 |
| c7i.xlarge (Intel) | 4 / 8 GiB | default | 43.4 s | 0.178 | ~130 | 2.15 |

Prices are approximate us-east-1 on-demand rates. "$ per 1k analyses" counts only busy time. An instance
that is mostly idle costs its monthly rate, whatever the speed.

## What the profiles showed

- **The run is CPU-bound even on a GPU.** On the g5 the detectors finish in about 13 s; the 21.9 s total is
  set by the supplementary review measurements (about 20 s), which run on the CPU. The GPU only removes
  EfficientNet-B4 and CNNDetection inference time.
- **AMD c7a is far faster than Intel c7i/m7i on the CPU torch build.** EfficientNet-B4 inference for 13 faces
  took 0.97 s on c7a.2xlarge and about 24-30 s on the Intel instances, with the same image
  (`torch 2.7.1+cpu`) and the same frames and faces. The cause was not investigated; c7a vCPUs are full cores,
  c7i vCPUs are hyperthreads.
- **More torch threads do not help.** `OMP_NUM_THREADS` 4 or 8 instead of the image's 2 was slower on
  c7i.2xlarge: four detectors already run at once and the CPUs were saturated (load average 8.5 on 8 vCPU).
- **`DEEPTRACE_FACE_DETECT_WORKERS`** helps only where cores are idle (c7i.2xlarge: 38.1 s to 32.6 s). It made
  c7a.2xlarge and g4dn.xlarge slower. Keep it at 1.
- **c7i.xlarge** fits `all-models` in 8 GiB (no out-of-memory kills); it is the budget option at about 43 s.
- Cold first requests on cloned instances (up to 212 s) mostly measure EBS lazy-loading from the snapshot, not
  the instance type.

Only timing was measured. Before relying on the c7a for review work, analyze a few files with known results
and compare verdicts and component scores. Thresholds were set on CPU runs, so they should match.

## Rerunning it

1. Launch candidates cloned from the current host with
   [infra/ec2/launch_benchmark_instances.sh](../../infra/ec2/launch_benchmark_instances.sh) (`launch`, `eips` when
   the subnet gives no public IPs, `list`, `terminate`). It runs anywhere the AWS CLI has EC2 access, such as
   CloudShell.
2. On each instance, sign-in can be turned off for the benchmark with a compose override that sets
   `DEEPTRACE_AUTH_ENABLED=false`, together with `DEEPTRACE_DEPLOYMENT_MODE=local` and the API bound to
   `127.0.0.1`. Do this only on throwaway instances.
3. Run [backend/scripts/instance_benchmark.py](../../backend/scripts/instance_benchmark.py) `run <file> --runs 5
   --restart` on each, copy the `bench-*.json` files back, and run `compare bench-*.json`.
4. Run `launch_benchmark_instances.sh terminate`, then deregister the benchmark AMI and delete its snapshot.
