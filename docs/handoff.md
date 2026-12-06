# Innovation Hub handoff

## Official repository

- Repository: [MSITS-AI-Innovation-Hub/SiliconPeaks](https://github.com/MSITS-AI-Innovation-Hub/SiliconPeaks)
- Source snapshot: team `main` at [`c0668a86ff8b7030b16715389ab386716cef912d`](https://github.com/tarbipyakurel21/deep_trace/commit/c0668a86ff8b7030b16715389ab386716cef912d)
- The Hub's initial repository commit is retained. Five grouped import commits bring in the final source snapshot without copying the team's development history.
- No new model, threshold, preprocessing or application behavior is introduced by this handoff.

## Publication scope

The repository includes application source, automated tests, model-download and evaluation tools, calibration metadata, deployment templates, documentation and selected demonstration screenshots. It excludes model weights, upstream vendor checkouts, datasets, uploaded media, case databases, credentials, Terraform state, private project documents, generated results and local agent/editor tooling.

The existing frontend/backend layout and colocated tests are retained to preserve build paths. Required Hub documentation is under `docs/`. The MIT license covers the team's code, not third-party models or assets; see [model terms](models/registry.md) and [data notes](data-notes.md). Restricted or unclear model redistribution rights remain deployment limitations. The code and configuration do not grant those rights.

Screenshots showing account lists, email headers or named report records are excluded. Remaining screenshots illustrate public/synthetic test media, not agency evidence. Team attribution remains in the README and application.

## Local setup and tests

Follow [setup.md](setup.md). A local CPU build is available without an NVIDIA GPU. Model downloads and full inference require separately obtained assets; software tests do not require checkpoints. Historical validation outcomes and their completion denominators remain in [testing.md](testing.md).

Import checks passed: 506 backend tests (5 skipped), 185 frontend tests, Python compilation, frontend type checking, production build and local Compose configuration validation. Full model inference and AWS deployment were not run for the import.

## AWS deployment is opt-in

Test CI runs on pushes and pull requests. The deploy job is skipped until the repository variable `ENABLE_AWS_DEPLOY` is set to `true`.

Before enabling it:

1. Plan the infrastructure in the intended Hub account. Set the host type, AMI, domain and service configuration explicitly.
2. Configure AWS OIDC trust for `repo:MSITS-AI-Innovation-Hub/SiliconPeaks:ref:refs/heads/main`.
3. Supply `AWS_ROLE_ARN`, `AWS_REGION`, `ECR_REGISTRY`, `MODEL_ASSETS_S3_URI` and `NEXT_PUBLIC_API_BASE_URL` as described in [setup.md](setup.md).
4. Obtain model assets under their applicable terms, verify hashes and put the private CI bundle at the configured S3 location.
5. Install a compatible NVIDIA driver and NVIDIA Container Toolkit on the GPU host. The current build uses CUDA 12.8; Terraform defaults to G6, and G7 Blackwell is also supported by the image. The architecture image is the G6 reference layout, not a live inventory of the Hub account.
6. Configure Cognito, database, media storage and allowed browser origins; then enable deployment.

Secrets, repository variables, AWS resources and the previous team's running deployment are not transferred by a Git push. The original team's repository and deployment are unchanged.

## Known release limits

This is an advisory PoC. Public benchmark results are not operational validation on DPS evidence, and completed-assessment accuracy must not be presented as accuracy across every submitted file. Jobs are in memory; reports retain prototype limitations. See [limitations.md](limitations.md).

The dependency lockfile is retained from the source snapshot. At import, `npm audit` reported seven advisories (one critical, four high and two moderate). Dependency remediation and security review are required before production use; the handoff does not silently upgrade application dependencies or claim production readiness.
