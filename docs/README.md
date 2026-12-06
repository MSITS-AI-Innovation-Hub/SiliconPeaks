# DeepTrace documentation

Start with the five closeout documents, then go to the topic folders for detail.

## Core

| Document | Contents |
|---|---|
| [architecture.md](architecture.md) | Components, request flow, storage, and known design limits |
| [handoff.md](handoff.md) | Official repository provenance, publication scope and deployment setup |
| [setup.md](setup.md) | Prerequisites, local run, configuration, AWS sandbox deployment |
| [testing.md](testing.md) | Automated test results, detector validation, calibration |
| [data-notes.md](data-notes.md) | What data is included, omitted, and where public datasets come from |
| [limitations.md](limitations.md) | PoC limits, disclaimer, security work needed before real use |

## Reference

| Document | Contents |
|---|---|
| [pipeline.md](pipeline.md) | How a recording is screened, step by step |
| [api.md](api.md) | API endpoints and response contracts |
| [forensics.md](forensics.md) | Non-AI forensic evidence panel |
| [reporting-guidance.md](reporting-guidance.md) | SWGDE guidance the report follows, and its scope |
| [design-system.md](design-system.md) | Frontend design rules |

## Models — [`models/`](models/)

| Document | Contents |
|---|---|
| [registry.md](models/registry.md) | Every model, what its score means, checkpoints, licenses |
| [setup.md](models/setup.md) | Model environments, downloads, adapter contract |
| [all-models-setup.md](models/all-models-setup.md) | Opt-in `all-models` profile |
| [experimental.md](models/experimental.md) | Experimental detectors not used by default |
| [scoring.md](models/scoring.md) | Score semantics |
| [orchestration.md](models/orchestration.md) | Parallel detectors, warm workers, GPU |
| [inference-audit.md](models/inference-audit.md) | Audit of model inference paths |

## Evaluation — [`evaluation/`](evaluation/)

| Document | Contents |
|---|---|
| [validation-results.md](evaluation/validation-results.md) | Verified validation results, splits, provenance |
| [methodology.md](evaluation/methodology.md) | Robustness and domain-shift evaluation plan |
| [instance-benchmark.md](evaluation/instance-benchmark.md) | EC2 instance comparison; raw results in [`benchmarks/`](evaluation/benchmarks/) |
| [cpu-profiling.md](evaluation/cpu-profiling.md) | CPU inference profiling |

## Deployment — [`deployment/`](deployment/)

| Document | Contents |
|---|---|
| [aws-deployment.md](deployment/aws-deployment.md) | EC2 host, S3 and Bedrock deployment and operations |
| [aws-services.md](deployment/aws-services.md) | Cognito sign-in, Aurora database, SES email |
| [s3-storage.md](deployment/s3-storage.md) | S3 media storage |
| [cloudfront.md](deployment/cloudfront.md) | Public HTTPS with CloudFront |

Infrastructure code: [`infra/terraform/`](../infra/terraform/README.md) and [`infra/ec2/`](../infra/ec2/README.md).

## Project — [`project/`](project/)

| Document | Contents |
|---|---|
| [proposal.md](project/proposal.md) | Original team proposal |
| [dps-scope-review.md](project/dps-scope-review.md) | Agency scope mapped to the implementation |
| [poc-implementation.md](project/poc-implementation.md) | Extended local PoC implementation notes |

## Research — [`research/`](research/)

| Document | Contents |
|---|---|
| [aasist-attribution-plan.md](research/aasist-attribution-plan.md) | Audio attribution research plan |
| [video-attribution-plan.md](research/video-attribution-plan.md) | Video attribution research plan |
| [explainability.md](research/explainability.md) | Explainability research |

## Images

Architecture diagrams and documentation images go in [`images/`](images/). UI screenshots go in [`demos/screenshots/`](../demos/screenshots/). Redact any data and caption each image before adding it.
